const escapeAttribute = value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function commandInput (command, label, clickable = true) {
  if (!clickable) return command
  return `<qqbot-cmd-input text="${escapeAttribute(command)}" show="${escapeAttribute(label)}"/>`
}
