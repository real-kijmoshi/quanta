export async function sampleSignature(doc) {
  const objects = structuredClone(doc.objects ?? {});
  for (const object of Object.values(objects)) {
    if (!Array.isArray(object?.props?.thread)) continue;
    // The old first-run importer made the sample comments relative to today.
    for (const message of object.props.thread) if (message && typeof message === "object") delete message.at;
  }
  const content = JSON.stringify([doc.name, objects, doc.strokes, doc.settings, doc.deleted ?? {}]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}
