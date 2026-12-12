function parseTime(value) {
  let text = value.trim();
  const compact = /^(\d{3,})(\.\d{1,3})?$/.exec(text);
  if (compact) {
    const [, digits, fraction = ''] = compact;
    const hours = digits.slice(0, -4);
    text = (hours ? hours + ':' : '') + digits.slice(-4, -2) + ':' + digits.slice(-2) + fraction;
  }
  if (!/^\d+(?::[0-5]\d){0,2}(?:\.\d{1,3})?$/.test(text)) return NaN;
  return text.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
}
