export const imageReference = /\[Image #(\d+)\]/g

/** Keep literal tags outside the known image range. Renumber the retained images in their new order. */
export function remapImageReferences(text: string, originalCount: number, retained: number[]) {
  return text.replace(imageReference, (tag, digits) => {
    const number = Number(digits)
    if (number < 1 || number > originalCount) return tag
    const index = retained.indexOf(number)
    return index < 0 ? '' : `[Image #${index + 1}]`
  })
}
