/** Explicit approximations for punctuation without an ASCII width variant.
 * Do not NFKC the whole message: that would rewrite units, circled numbers,
 * mathematical letters and other meaningful non-punctuation text.
 */
const GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["、､﹑", ","], ["。｡", "."],
  ["‘’‚‛′‵", "'"], ["“”„‟″‶〝〞〟", '"'],
  ["‴‷", '"""'],
  ["「『｢", '"'], ["」』｣", '"'],
  ["〈《", "<"], ["〉》", ">"],
  ["【〔〖〘〚", "["], ["】〕〗〙〛", "]"],
  ["｟", "("], ["｠", ")"],
  ["‐‑‒–—―−﹘", "-"], ["〜～〰", "~"],
  ["…", "..."], ["‥", ".."], ["⋯", "..."],
  ["·・･‧•﹅﹆", "."], ["‖", "||"],
  ["﹉﹊﹋﹌", "-"], ["﹍﹎﹏", "_"],
  ["‼", "!!"], ["⁇", "??"], ["⁈", "?!"], ["⁉", "!?"],
  ["⁄∕", "/"], ["∖", "\\"],
];
const REPLACEMENTS = new Map(GROUPS.flatMap(([characters, replacement]) =>
  Array.from(characters, (character) => [character, replacement] as const)));

export function convertPunctuation(text: string): string {
  return Array.from(text, (character) => {
    const explicit = REPLACEMENTS.get(character);
    if (explicit !== undefined) return explicit;
    const code = character.codePointAt(0)!;
    // Entire fullwidth ASCII range, including letters/digits, plus ideographic space.
    if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
    if (code === 0x3000) return " ";
    // Vertical/small presentation forms and fullwidth currency/symbol variants.
    // Normalize only these ranges, then map the resulting Chinese punctuation.
    if ((code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff5f && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) {
      const normalized = character.normalize("NFKC");
      if (normalized !== character) return convertPunctuation(normalized);
    }
    return character;
  }).join("");
}

/** Never turn prose beginning with fullwidth ! or / into an executable command. */
export function convertPromptPunctuation(text: string, enabled: boolean): string {
  if (!enabled || /^[!/]/.test(text.trimStart())) return text;
  const converted = convertPunctuation(text);
  if (/^[!/]/.test(converted.trimStart())) {
    return converted.replace(/^(\s*)[!/]/, (_match, whitespace: string) =>
      whitespace + text.trimStart()[0]);
  }
  return converted;
}

// Consume the left character only; the right one can start the next pair.
const hanOrDigit = "[\\p{Script=Han}0-9０-９]";
const english = "[A-Za-zＡ-Ｚａ-ｚ]";
const internalSpaces = new RegExp(
  `(${hanOrDigit})\\p{Zs}+(?=${hanOrDigit}|${english})|(${english})\\p{Zs}+(?=${hanOrDigit})`,
  "gu",
);

export function removePromptSpaces(text: string): string {
  if (/^[!/]/.test(text.trimStart())) return text;
  return text.replace(internalSpaces, "$1$2");
}

function browserSwitch(key: string, initial: boolean) {
  const change = key + "-change";
  let fallback = initial;
  return {
    read() {
      try {
        const stored = localStorage.getItem(key);
        return stored === null ? fallback : stored !== "false";
      } catch { return fallback; }
    },
    write(enabled: boolean) {
      fallback = enabled;
      try { localStorage.setItem(key, String(enabled)); } catch { /* Keep working in memory. */ }
      window.dispatchEvent(new Event(change));
    },
    subscribe(listener: () => void) {
      const onStorage = (event: StorageEvent) => {
        if (event.key === key || event.key === null) { fallback = initial; listener(); }
      };
      window.addEventListener("storage", onStorage);
      window.addEventListener(change, listener);
      return () => {
        window.removeEventListener("storage", onStorage);
        window.removeEventListener(change, listener);
      };
    },
  };
}

export const { read: readPunctuationConversion, write: writePunctuationConversion, subscribe: subscribePunctuationConversion } =
  browserSwitch("omp-web:punctuation-conversion", true);
export const spaceRemoval = browserSwitch("omp-web:space-removal", false);
