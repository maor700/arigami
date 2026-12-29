/** A text from the locale files whose commands stand between backticks. */
export default function CodeText({ text }) {
  return String(text).split('`').map((part, i) => (i % 2 ? <code key={i} dir="ltr" className="font-mono">{part}</code> : part));
}
