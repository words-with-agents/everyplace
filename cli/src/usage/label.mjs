const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const SECRET_PREFIX = /^(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs]|akia|eyj|npm|hf|shpat)[-_]/i

export function label(value) {
  if (typeof value !== "string" || !LABEL.test(value) || value.split(":").some(part => SECRET_PREFIX.test(part))) return "other"
  // A long letters-and-digits run reads like a token, not a name.
  for (const run of value.match(/[A-Za-z0-9]{20,}/g) ?? []) if (/\d/.test(run) && /[A-Za-z]/.test(run)) return "other"
  return value
}
