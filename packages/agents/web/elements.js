export function el(tag, className, ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children)
  return node
}

export function button(label, className, click, ...children) {
  const node = el("button", className, ...children)
  node.type = "button"
  node.setAttribute("aria-label", label)
  node.addEventListener("click", click)
  return node
}

export function svg(tag, attributes, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag)
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
  node.append(...children)
  return node
}
