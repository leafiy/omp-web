import type { FormAnswer } from "./types";

// OMP expects an array only for checkbox groups with multiple options.
// FormData omits unchecked controls, so group membership comes from the form.
export function ompFormAnswer(data: FormData, groups: ReadonlySet<string>): FormAnswer {
  const answers = new Map<string, string | string[]>();
  for (const name of groups) answers.set(name, []);
  for (const [name, value] of data) {
    const current = answers.get(name);
    if (Array.isArray(current)) current.push(String(value));
    else answers.set(name, String(value));
  }
  return Object.fromEntries(answers);
}
