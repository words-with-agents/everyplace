import {createHash} from 'node:crypto'
export const identity = (provider,email) => createHash('sha256').update(provider+'\0'+email.trim().toLowerCase()).digest('hex')

function iso(day) {
  if (!day || !/^[A-Z][a-z]+ \d{1,2}, 20\d\d$/.test(day)) return
  const d = new Date(day+' 00:00:00 GMT')
  if (Number.isNaN(+d) || d.getUTCDate() !== Number(day.split(' ')[1].replace(',',''))) return
  return d.toISOString().slice(0,10)
}

export function google(row) {
  const title = row.match(/^(Google AI (?:Pro|Ultra|Plus))(?: \((\d+(?:\.\d+)? [GT]B)\))?$/m)
  if (!title || !/^Google One$/m.test(row)) return
  const info = { tier:title[1] }
  if (title[2]) info.storage = title[2]
  const end = iso(row.match(/(?:Your subscription will end on|Expires on) ([A-Z][a-z]+ \d{1,2}, 20\d\d)/)?.[1])
  const next = iso(row.match(/Next payment:[^\n]*? on ([A-Z][a-z]+ \d{1,2}, 20\d\d)/)?.[1])
  if (end) info.endsOn = end
  else if (next && !/cancel|paus|expire|suspend|resubscribe|declined/i.test(row)) info.renewsOn = next
  else return
  return info
}

export function codex(view) {
  const match = view.match(/^ChatGPT (Pro(?: \d+)?|Plus|Go)\n([^\n]+)$/m)
  if (!match) return
  const [,tier,line] = match
  const date = iso(line.match(/\b([A-Z][a-z]+ \d{1,2}, 20\d\d)\.?$/)?.[1])
  if (!date) return
  const next = line.match(/changes to (?:ChatGPT )?(Pro(?: \d+)?|Plus|Go) on /i)
  const info = {tier}
  if (next) Object.assign(info,{changesOn:date,nextTier:next[1]})
  else if (/\b(ends|expires|will (?:end|expire|be cancel+ed)|cancel+ed) on |\bcancel+ed and won['’]t renew\b/i.test(line)) info.endsOn = date
  else if (/\b(?:plan|subscription|membership) (?:will )?(?:auto[- ]?)?renews? on /i.test(line)) info.renewsOn = date
  else return
  const credit = view.match(/\$(\d+) in API credits each month/)
  if (credit) info.apiCredit = Number(credit[1])
  return info
}
