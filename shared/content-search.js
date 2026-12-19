// Shared by board search, notebook search, and server workspace search.
export function searchableObjectText(object) {
  const props = object.props;
  const clips = Array.isArray(props?.audioClips) ? props.audioClips : [];
  return [object.text, props?.pdfText, props?.recognizedText, ...clips.map((clip) => clip?.transcript)]
    .filter(Boolean).join("\n");
}
