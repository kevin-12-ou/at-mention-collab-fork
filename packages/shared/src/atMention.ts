/**
 * Leading `@` mentions turn one message into several threads (fan-out) or one led collaboration.
 * Only the mention run at the start of the text is parsed; a `model:` token elsewhere keeps its
 * upstream meaning. The caller passes the candidates, so this stays a pure, client-agnostic module.
 */
import { rankComposerModelMentionsWithQuery } from "./composerModelMentions.ts";
import { scoreModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";

export type AtMentionMode = "none" | "fanout" | "collab";

/** A word offered after an `@alias` mention, with its own span and optional `:effort` suffix. */
export interface OfferedMentionWord {
  readonly word: string;
  readonly effort: string | undefined;
  readonly start: number;
  readonly end: number;
}

export type ParsedMention =
  /** A `model:<instance>/<slug>` token chosen from the composer menu. */
  | {
      readonly kind: "token";
      readonly instanceId: string;
      readonly model: string;
      readonly nextWord: undefined;
      /** Offsets of this mention's own token, in the trimmed body; the prompt is what lies outside them. */
      readonly start: number;
      readonly end: number;
    }
  /**
   * Hand-typed `@alias model-word`. The tokens after it that could name the model are
   * `nextWords`; `nextWord` is the first of them, kept for callers that read one word.
   */
  | {
      readonly kind: "alias";
      readonly agent: string | undefined;
      readonly words: readonly [string];
      readonly effort: string | undefined;
      readonly nextWord: string | undefined;
      /** Every model word offered after the mention, in order, up to three. */
      readonly nextWords: ReadonlyArray<string>;
      /** Spans and optional `:effort` values of each offered word, in order. */
      readonly offeredWords: ReadonlyArray<OfferedMentionWord>;
      readonly start: number;
      readonly end: number;
    };

/** A mention resolved to one model, in the shape a launch's `modelSelection` takes. */
export interface AtMentionTarget {
  readonly instanceId: string;
  readonly model: string;
  /** The model's options, such as its thinking effort. Absent leaves them to the model's default. */
  readonly options?:
    | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    | undefined;
}

export interface AtMentionParseError {
  readonly raw: string;
  readonly reason: "no-match" | "ambiguous";
  readonly candidates: ReadonlyArray<string>;
}

export interface ParsedLeadingMentions {
  readonly mode: AtMentionMode;
  readonly mentions: ReadonlyArray<ParsedMention>;
  /** The text after the mentions, with the separators between them trimmed. */
  readonly prompt: string;
  /** The trimmed text the mentions were read from, so a resolver can rebuild the prompt. */
  readonly text: string;
  /** The spans of the collab marker and its lead, which are never part of the prompt. */
  readonly fixedSpans: ReadonlyArray<readonly [number, number]>;
  /** The collab marker's lead, when the user wrote `@@glm ...` without a space. */
  readonly collabLead: ParsedMention | undefined;
  readonly errors: ReadonlyArray<AtMentionParseError>;
}

export interface AtMentionParseOptions {
  /** The collab marker. `@@` by default; `@@ @glm @ds task` and `@@glm @ds task` both parse. */
  readonly collabMarker?: string;
  /** `@alias` → provider instance id, optionally narrowed with a model glob (`antigravity:gemini-*`). */
  readonly aliases?: Readonly<Record<string, string>>;
}

export const DEFAULT_COLLAB_MARKER = "@@";

export const DEFAULT_AT_MENTION_ALIASES: Readonly<Record<string, string>> = {
  agy: "antigravity",
  antigravity: "antigravity",
  ag: "antigravity",
  gemini: "antigravity:gemini-*",
  gm: "antigravity:gemini-*",
  claude: "claudeAgent",
  cc: "claudeAgent",
  opus: "claudeAgent:claude-opus-*",
  sonnet: "claudeAgent:claude-sonnet-*",
  codex: "codex",
  gpt: "codex",
  cursor: "cursor",
  opencode: "opencode",
};

// Like the upstream `collectComposerModelMentions` pattern, but the slug runs to whitespace so
// ids with commas (such as JSON-encoded model slugs) survive; `trimSlugs` drops trailing prose.
const MODEL_TOKEN = /^model:([a-zA-Z][a-zA-Z0-9_-]*)\/(\S+)/u;
// No `g` flag: `.test` on a global regex is stateful, and the tokenizer calls it per character.
// Only whitespace and commas split tokens; a colon stays inside `model:codex/gpt` and `@neon:high`.
const SEPARATORS = /[\s,，]+/u;
const EFFORT = /^[a-z][a-z0-9_-]*$/u;
const AGENT_WORD = /^[\p{L}\p{M}\p{N}_.-]+$/u;

function isFullWidthAt(char: string): boolean {
  return char === "＠";
}

function isAtChar(char: string): boolean {
  return char === "@" || isFullWidthAt(char);
}

/** Length of a leading collab marker on `token`, accepting full-width `＠` for default `@@`. */
function matchCollabMarker(token: string, collabMarker: string): number | undefined {
  if (token.startsWith(collabMarker)) return collabMarker.length;
  if (
    collabMarker === DEFAULT_COLLAB_MARKER &&
    token.length >= 2 &&
    isAtChar(token[0]!) &&
    isAtChar(token[1]!)
  ) {
    return 2;
  }
  return undefined;
}

function trimSlugs(slug: string): string {
  // Mirrors `trimModelSlug`: sentence punctuation that wraps a mention is prose, not the slug.
  let end = slug.length;
  while (end > 0 && ".;:!?。！？；：".includes(slug[end - 1]!)) end -= 1;
  return slug.slice(0, end);
}

/** Splits the leading run of the text into whitespace-separated tokens with their offsets. */
function leadingTokens(
  text: string,
): ReadonlyArray<{ readonly value: string; readonly start: number; readonly end: number }> {
  const tokens: Array<{ value: string; start: number; end: number }> = [];
  let index = 0;
  while (index < text.length) {
    // Anchored: an unanchored exec would find the first separator anywhere and skip the token before it.
    const separator = /^[ \t\r\n,，]+/u.exec(text.slice(index));
    index += separator?.[0].length ?? 0;
    if (index >= text.length) break;
    let end = index;
    // A `model:` token runs to the next whitespace: its slug may hold commas, as in
    // `model:provider/["scope","model-id"]`, which the upstream menu inserts as-is.
    const isModelToken = text.startsWith("model:", index);
    while (end < text.length && !(isModelToken ? /\s/u : SEPARATORS).test(text[end]!)) {
      if (!isModelToken && text[end] === "：") {
        // Keep `：effort` together; split `：任务` right after `：` so CJK prose is never swallowed.
        let restEnd = end + 1;
        while (restEnd < text.length && !SEPARATORS.test(text[restEnd]!)) restEnd += 1;
        const afterColon = text.slice(end + 1, restEnd);
        if (afterColon.length > 0 && EFFORT.test(afterColon)) {
          end = restEnd;
        } else {
          end += 1;
        }
        break;
      }
      end += 1;
    }
    tokens.push({ value: text.slice(index, end), start: index, end });
    index = end;
  }
  return tokens;
}

function parseEffort(word: string): { readonly head: string; readonly effort: string | undefined } {
  const colon = word.search(/[:：]/u);
  // A trailing colon (`@codex: @claude`) separates mentions; an effort id must follow one.
  if (colon < 0 || colon === word.length - 1) {
    return { head: word.replace(/[:：]+$/u, ""), effort: undefined };
  }
  const tail = word.slice(colon + 1);
  return EFFORT.test(tail)
    ? { head: word.slice(0, colon), effort: tail }
    : { head: word, effort: undefined };
}

/** `@agy neon:high` carries the effort on the offered model word, not on the alias. */
function splitOfferedEffort(word: string): {
  readonly word: string;
  readonly effort: string | undefined;
} {
  const { head, effort } = parseEffort(word);
  return { word: head, effort };
}

/**
 * One `@...` token. Accepts `@alias/model`, `@alias-model`, `@model`, `@model:effort` and
 * `@alias:effort`. The full-width `＠` reads as `@`.
 */
interface AliasBody {
  readonly kind: "alias";
  readonly agent: string | undefined;
  readonly words: readonly [string];
  readonly effort: string | undefined;
}

/** `@alias`, `@alias/model`, `@model`, `@model:effort`; `＠` reads as `@`. */
function parseAtToken(token: string): AliasBody | undefined {
  if (token.length < 2) return undefined;
  if (!isAtChar(token[0]!)) return undefined;
  const body = token.slice(1);
  if (body.length === 0 || isAtChar(body[0]!)) return undefined;
  const { head, effort } = parseEffort(body);
  if (head.length === 0) return undefined;
  const slash = head.indexOf("/");
  if (slash >= 0) {
    const agent = head.slice(0, slash);
    const model = head.slice(slash + 1);
    return agent.length > 0 && model.length > 0 && AGENT_WORD.test(agent)
      ? { kind: "alias", agent, words: [model], effort }
      : undefined;
  }
  return AGENT_WORD.test(head)
    ? { kind: "alias", agent: undefined, words: [head], effort }
    : undefined;
}

/** The most model words a mention may take from the text after it. */
const MAX_OFFERED_WORDS = 3;

/** Adds the span and offered-word fields a mention carries, so its prompt can be rebuilt. */
function withSpan(
  body: AliasBody,
  start: number,
  end: number,
  offeredWords: ReadonlyArray<OfferedMentionWord> = [],
): ParsedMention {
  const nextWords = offeredWords.map((entry) => entry.word);
  return { ...body, nextWord: nextWords[0], nextWords, offeredWords, start, end };
}

/**
 * Parses the mention run at the start of `text`. A message that does not start with `@`,
 * `＠` or `model:` is returned untouched as `mode: "none"` with the whole text as the prompt.
 * `\@` at the very start escapes the marker.
 */
export function parseLeadingMentions(
  text: string,
  options: AtMentionParseOptions = {},
): ParsedLeadingMentions {
  const collabMarker = options.collabMarker ?? DEFAULT_COLLAB_MARKER;
  const none: ParsedLeadingMentions = {
    mode: "none",
    mentions: [],
    prompt: text,
    text,
    fixedSpans: [],
    collabLead: undefined,
    errors: [],
  };
  const trimmedStart = text.length - text.trimStart().length;
  const body = text.slice(trimmedStart);
  if (body.length === 0) return none;
  if (body.startsWith("\\@") || body.startsWith("\\＠")) return none;

  const tokens = leadingTokens(body);
  if (tokens.length === 0) return none;
  const first = tokens[0]!;
  let mode: AtMentionMode = "fanout";
  let collabLead: ParsedMention | undefined;
  let startIndex = 0;

  const collabPrefixLen = matchCollabMarker(first.value, collabMarker);
  if (collabPrefixLen !== undefined && first.value.length === collabPrefixLen) {
    mode = "collab";
    startIndex = 1;
  } else if (collabPrefixLen !== undefined && collabPrefixLen > 1) {
    // `@@glm` / `@@model:z/g`: the marker is glued to the lead mention; its remainder is the lead.
    mode = "collab";
    const remainder = first.value.slice(collabPrefixLen);
    const modelToken = MODEL_TOKEN.exec(remainder);
    const aliasLead = modelToken === null ? parseAtToken(`@${remainder}`) : undefined;
    const lead: ParsedMention | undefined =
      modelToken !== null
        ? {
            kind: "token",
            instanceId: modelToken[1]!,
            model: trimSlugs(modelToken[2]!),
            nextWord: undefined,
            start: first.start,
            end: first.end,
          }
        : aliasLead === undefined
          ? undefined
          : withSpan(aliasLead, first.start, first.end);
    collabLead = lead;
    startIndex = 1;
  }

  const mentions: ParsedMention[] = [];
  const errors: AtMentionParseError[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const modelToken = MODEL_TOKEN.exec(token.value);
    if (modelToken !== null) {
      const model = trimSlugs(modelToken[2]!);
      if (model.length > 0) {
        mentions.push({
          kind: "token",
          instanceId: modelToken[1]!,
          model,
          nextWord: undefined,
          start: token.start,
          end: token.end,
        });
        index += 1;
        continue;
      }
    }
    const mention = parseAtToken(token.value);
    if (mention === undefined) break;
    // A model name may span several tokens (`kimi k3.1 pro`): the tokens after the mention
    // are only offered here. `resolveLeadingMentions` takes the longest run that still names
    // a model, so the prompt never loses a word the user typed for the task.
    const offered: Array<OfferedMentionWord> = [];
    for (
      let cursor = index + 1;
      cursor < tokens.length && offered.length < MAX_OFFERED_WORDS;
      cursor += 1
    ) {
      const offeredToken = tokens[cursor]!;
      const candidate = splitOfferedEffort(offeredToken.value);
      if (
        isAtChar(candidate.word[0] ?? "") ||
        matchCollabMarker(candidate.word, collabMarker) !== undefined ||
        MODEL_TOKEN.exec(candidate.word) !== null ||
        !AGENT_WORD.test(candidate.word)
      ) {
        break;
      }
      offered.push({
        word: candidate.word,
        effort: candidate.effort,
        start: offeredToken.start,
        end: offeredToken.end,
      });
    }
    mentions.push(withSpan(mention, token.start, token.end, offered));
    // The offered words are not mentions, so the run continues past them to a following one.
    // `resolveLeadingMentions` ends the run at the first mention that leaves words untaken.
    index += 1 + offered.length;
    continue;
  }

  if (mode === "fanout" && mentions.length === 0) return none;
  // A bare `@@ task` is a collab request on the default lead and workers; the caller fills them in.

  // The prompt is the text outside every mention's own span, so an offered word the resolver
  // does not take stays where the user typed it, even between two mentions.
  // The `@@` marker itself is never part of the prompt; a glued lead already carries its span.
  const fixedSpans: Array<readonly [number, number]> = [];
  if (mode === "collab" && collabLead === undefined)
    fixedSpans.push([tokens[0]!.start, tokens[0]!.end]);
  if (collabLead !== undefined) fixedSpans.push([collabLead.start, collabLead.end]);
  const covered = [
    ...mentions.map((mention) => [mention.start, mention.end] as const),
    ...fixedSpans,
  ];
  covered.sort((a, b) => a[0] - b[0]);
  const prompt = spliceUncovered(body, covered);
  return { mode, mentions, prompt, text: body, fixedSpans, collabLead, errors };
}

/** Joins the parts of `text` outside `spans`, trimming the separators between them. */
function spliceUncovered(text: string, spans: ReadonlyArray<readonly [number, number]>): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts
    .map((part) => part.replace(/^[\s,，]+/u, "").replace(/[\s,，]+$/u, ""))
    .filter((part) => part.length > 0)
    .join(" ");
}
export interface ResolvedLeadingMentions {
  readonly mode: AtMentionMode;
  readonly lead: ResolvedMention | undefined;
  readonly resolved: ReadonlyArray<Exclude<ResolvedMention, { readonly _tag: "notFound" }>>;
  readonly prompt: string;
  readonly errors: ReadonlyArray<AtMentionParseError>;
}

/**
 * Resolves each mention with the longest run of offered model words that names a model; the
 * rest go back to the prompt. The run ends at the first mention that leaves a word, so an `@`
 * inside the task is never read as another thread. An unresolved mention is reported.
 */
export function resolveLeadingMentions(
  parsed: ParsedLeadingMentions,
  candidates: ReadonlyArray<MentionCandidate>,
  options: { readonly aliases?: Readonly<Record<string, string>> } = {},
): ResolvedLeadingMentions {
  const aliases = normalizeAliases(options.aliases ?? DEFAULT_AT_MENTION_ALIASES);
  const resolved: ResolvedLeadingMentions["resolved"][number][] = [];
  const errors: AtMentionParseError[] = [];
  const spans: Array<readonly [number, number]> = [...parsed.fixedSpans];
  for (const mention of parsed.mentions) {
    const offered = mention.kind === "alias" ? mention.offeredWords : [];
    // The longest run of offered words that names a model is the one taken: the user typed it
    // right after the mention, so it is not the start of the task. One word fewer is the fallback.
    let chosen: ResolvedMention = { _tag: "notFound" };
    let taken = 0;
    for (let count = offered.length; ; count -= 1) {
      const attempt = resolveMention(mention, candidates, {
        ...options,
        aliases,
        query: queryFor(mention, aliases, count),
      });
      if (attempt._tag === "ok" || count === 0) {
        const offeredEffort = offered
          .slice(0, count)
          .find((entry) => entry.effort !== undefined)?.effort;
        chosen =
          attempt._tag === "ok" ? { ...attempt, effort: attempt.effort ?? offeredEffort } : attempt;
        taken = count;
        break;
      }
    }
    if (chosen._tag === "ok") resolved.push(chosen);
    else errors.push(toError(mention, chosen));
    spans.push([mention.start, mention.end]);
    for (const entry of offered.slice(0, taken)) {
      spans.push([entry.start, entry.end]);
    }
    // A word the mention left is the task's first; mentions read inside it are the user's text.
    if (taken < offered.length) break;
  }
  spans.sort((a, b) => a[0] - b[0]);
  const prompt = spliceUncovered(parsed.text, spans);
  const lead =
    parsed.collabLead === undefined
      ? undefined
      : resolveMention(parsed.collabLead, candidates, { ...options, aliases });
  if (parsed.collabLead !== undefined && lead !== undefined && lead._tag !== "ok") {
    errors.push(toError(parsed.collabLead, lead));
  }
  return { mode: parsed.mode, lead, resolved, prompt, errors };
}

/** A mention and why it did not resolve, in the shape the parse errors carry. */
export function toError(
  mention: ParsedMention,
  result: Exclude<ResolvedMention, { readonly _tag: "ok" }>,
): AtMentionParseError {
  return {
    raw:
      mention.kind === "token" ? `${mention.instanceId}/${mention.model}` : mention.words.join(" "),
    reason: result._tag === "ambiguous" ? "ambiguous" : "no-match",
    candidates: result._tag === "ambiguous" ? describeAmbiguous(result.candidates) : [],
  };
}

export interface MentionCandidate {
  readonly instanceId: string;
  readonly model: string;
  readonly label: string;
  readonly providerDisplayName: string;
  readonly driverKind: string;
  readonly favorite: boolean;
  readonly enabled: boolean;
  readonly canRunChildTask: boolean;
}

export type ResolvedMention =
  | {
      readonly _tag: "ok";
      readonly instanceId: string;
      readonly model: string;
      readonly effort: string | undefined;
    }
  | { readonly _tag: "ambiguous"; readonly candidates: ReadonlyArray<MentionCandidate> }
  | { readonly _tag: "notFound" };

function toSearchable(candidate: MentionCandidate): ModelPickerSearchableModel {
  return {
    name: candidate.label,
    driverKind: candidate.driverKind,
    providerDisplayName: candidate.providerDisplayName,
    ...(candidate.model !== candidate.label ? { slug: candidate.model } : {}),
    isFavorite: candidate.favorite,
  };
}

function normalizeAliases(
  aliases: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(aliases)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function matchesAlias(candidate: MentionCandidate, target: string): boolean {
  const colon = target.indexOf(":");
  const instanceId = colon < 0 ? target : target.slice(0, colon);
  if (candidate.instanceId !== instanceId) return false;
  if (colon < 0) return true;
  const glob = target.slice(colon + 1).toLowerCase();
  const pattern = `^${glob.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*")}$`;
  return new RegExp(pattern, "u").test(candidate.model.toLowerCase());
}

function labelOf(candidate: MentionCandidate): string {
  return `${candidate.providerDisplayName}/${candidate.label}`;
}

/** The text searched in model names: an alias word is dropped, then `offeredCount` words follow. */
function queryFor(
  mention: ParsedMention,
  aliases: Readonly<Record<string, string>>,
  offeredCount: number = 0,
): string {
  if (mention.kind === "token") return mention.model;
  const words = [...mention.words];
  if (mention.agent === undefined && aliases[words[0]!.toLowerCase()] !== undefined) {
    words.shift();
  }
  words.push(...mention.nextWords.slice(0, offeredCount));
  return words.join(" ");
}

function describeAmbiguous(
  candidates: ReadonlyArray<MentionCandidate>,
): AtMentionParseError["candidates"] {
  return candidates.map((candidate) => `${labelOf(candidate)}${candidate.favorite ? "★" : ""}`);
}

/**
 * Resolves one parsed mention against the enabled candidates. A hand-typed word ranks with the
 * same function as the composer menu, so `@glm` finds what the menu would show. Favorites win
 * ties; an exact tie between non-favorites is reported, never guessed.
 */
export function resolveMention(
  mention: ParsedMention,
  candidates: ReadonlyArray<MentionCandidate>,
  options: { readonly aliases?: Readonly<Record<string, string>>; readonly query?: string } = {},
): ResolvedMention {
  const aliases = normalizeAliases(options.aliases ?? DEFAULT_AT_MENTION_ALIASES);
  const enabled = candidates.filter((candidate) => candidate.enabled);
  if (mention.kind === "token") {
    const direct = enabled.find(
      (candidate) =>
        candidate.instanceId === mention.instanceId && candidate.model === mention.model,
    );
    return direct === undefined
      ? { _tag: "notFound" }
      : { _tag: "ok", instanceId: direct.instanceId, model: direct.model, effort: undefined };
  }

  // `@codex/gpt` names the alias before the slash; `@codex gpt` and `@claude` name it as the first word.
  // A first word that is not a known alias is a model word, searched across every provider.
  const firstWord = mention.words[0];
  const explicitAgent = mention.agent?.toLowerCase();
  const agentKey =
    explicitAgent ??
    (firstWord !== undefined && aliases[firstWord.toLowerCase()] !== undefined
      ? firstWord.toLowerCase()
      : undefined);
  const aliasTarget = agentKey === undefined ? undefined : aliases[agentKey];
  const scoped =
    agentKey === undefined
      ? enabled
      : aliasTarget === undefined
        ? enabled.filter((candidate) => candidate.instanceId.toLowerCase() === agentKey)
        : enabled.filter((candidate) => matchesAlias(candidate, aliasTarget));

  // The alias word itself (`codex`, `claude`) narrows the providers; it is not searched for in model names,
  // so `@codex gpt` queries `gpt` and `@claude` queries the provider alone.
  const query = options.query ?? queryFor(mention, aliases);
  if (query.trim().length === 0) {
    // `@claude` alone: the provider's favorite, else its first enabled model.
    const pick = scoped.find((candidate) => candidate.favorite) ?? scoped[0];
    return pick === undefined
      ? { _tag: "notFound" }
      : { _tag: "ok", instanceId: pick.instanceId, model: pick.model, effort: mention.effort };
  }
  const { items: ranked, query: effectiveQuery } = rankComposerModelMentionsWithQuery(
    scoped,
    query,
    toSearchable,
  );
  if (ranked.length === 0) return { _tag: "notFound" };
  // `rankComposerModelMentions` already sorts favorites first on an equal score, so a
  // tie is only ambiguous when neither of the two best is a favorite.
  const top = ranked[0]!;
  const second = ranked[1];
  if (second !== undefined && !top.favorite && !second.favorite) {
    const topScore = scoreModelPickerSearch(toSearchable(top), effectiveQuery);
    const secondScore = scoreModelPickerSearch(toSearchable(second), effectiveQuery);
    if (topScore !== null && topScore === secondScore) {
      return { _tag: "ambiguous", candidates: ranked.slice(0, 3) };
    }
  }
  return { _tag: "ok", instanceId: top.instanceId, model: top.model, effort: mention.effort };
}

export { describeAmbiguous };
