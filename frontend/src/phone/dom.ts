// Restrict imperative access to the persistent shell (login, connection,
// notifications and task navigation). Chat and task content belongs to React.
type PhoneElements = {
  '#inbox': HTMLDialogElement
  '#confirm': HTMLDialogElement
  '#order': HTMLFormElement
  '#pair': HTMLFormElement
  '#tasks': HTMLSelectElement
  '#mode': HTMLSelectElement
  '#order textarea': HTMLTextAreaElement
  '#code': HTMLInputElement
}
export function $<T extends string>(selector: T) {
  const element =
    document.querySelector<T extends keyof PhoneElements ? PhoneElements[T] : HTMLElement>(selector)
  if (!element) throw Error(`找不到手机端控件 ${selector}`)
  return element
}
