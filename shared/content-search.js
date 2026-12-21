// Shared by board search and server workspace search.
export function searchableObjectText(object) {
  return [object.text, object.props?.pdfText].filter(Boolean).join("\n");
}
