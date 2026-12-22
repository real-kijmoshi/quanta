// The Assistant section in Settings: your own provider key for the assistant panel, and
// how to let your own AI program work on these boards over MCP.
import { copyText, el, shortcut, toast } from "./core.js";
import { api } from "./doc.js";

export const PROVIDERS = {
  openai: { name: "OpenAI", placeholder: "sk-…", note: "An OpenAI API key. ChatGPT subscriptions do not include API access.", url: "https://platform.openai.com/api-keys" },
  anthropic: { name: "Anthropic", placeholder: "sk-ant-…", note: "An Anthropic API key. Claude subscriptions do not include API access.", url: "https://console.anthropic.com/settings/keys" },
  openrouter: { name: "OpenRouter", placeholder: "sk-or-…", note: "One key for many models.", url: "https://openrouter.ai/keys" },
};

/** Connect a provider with a key, or disconnect it with null. */
export const saveKey = (id, key) => api(`/api/connections/providers/${id}`, key === null ? { method: "DELETE" } : { method: "PUT", body: { key } });

const when = (time) => (time ? new Date(time).toLocaleDateString() : "never");

async function copy(text, label) {
  if (await copyText(text)) toast(`${label} copied`);
  else toast(shortcut("Copy failed. Select the text and press Ctrl+C."), "bad");
}

/** What to paste where, per program: [name, steps, what to copy]. */
function recipes(data, token = null) {
  const url = data.mcpUrl;
  const json = (value) => JSON.stringify({ mcpServers: { quanta: value } }, null, 2);
  const remote = { url, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) };
  return [
    data.program
      ? ["Claude Desktop", "In Claude, open Settings → Developer → Edit Config. Paste this into the file it shows; if the file already has “mcpServers”, add only the “quanta” part to it. Then quit Claude completely and open it again. Quanta starts by itself when Claude needs it.", json(data.program)]
      : ["Claude or ChatGPT", "Add a custom connector and paste this address. Anyone who has it can change your boards, so treat it like a password.", `${url}/${token}`],
    ["Claude Code", "Run this once in a terminal.", `claude mcp add --transport http quanta ${url}${token ? ` --header "Authorization: Bearer ${token}"` : ""}`],
    ["Cursor", "Paste this into the file .cursor/mcp.json in your home folder or project.", json(remote)],
    ["Other", `Any program that can use MCP over HTTP. Enter this address${token ? ` and the header “Authorization: Bearer ${token}”` : ""}.`, url],
  ];
}

function recipePicker(data, token = null) {
  const list = recipes(data, token);
  const box = el("div", { class: "assistant-recipe" });
  const tabs = el("div", { class: "settings-seg", role: "radiogroup", "aria-label": "Program" });
  const show = (index) => {
    const [name, steps, text] = list[index];
    [...tabs.children].forEach((tab, at) => tab.setAttribute("aria-checked", String(at === index)));
    box.replaceChildren(el("p", { class: "hint", text: steps }), el("pre", { text }), el("button", { class: "ghost-btn small", type: "button", text: "Copy", onclick: () => copy(text, `${name} setup`) }));
  };
  tabs.append(...list.map(([name], index) => el("button", { type: "button", role: "radio", text: name, onclick: () => show(index) })));
  show(0);
  return el("div", { class: "assistant-reveal" }, [tabs, box]);
}

const EXAMPLES = "Then ask, for example: “Make a board for my trip with a kanban list”, “Tidy up the cards on my Physics board” or “Turn these notes into a flowchart in Quanta”.";

export function assistantSettings() {
  const root = el("section", { class: "assistant-settings" });
  let fresh = null;

  const changed = (data) => {
    render(data);
    // The assistant panel re-reads its provider list.
    document.dispatchEvent(new CustomEvent("quanta:assistants-changed"));
  };
  const run = async (button, work) => {
    button.disabled = true;
    try { await work(); }
    catch (issue) { toast(issue.message, "bad"); }
    finally { button.disabled = false; }
  };

  const providerRow = (data, provider) => {
    const meta = PROVIDERS[provider.id];
    const input = el("input", { class: "folder-input", type: "password", autocomplete: "off", placeholder: provider.connected ? `Connected ${provider.hint} · paste a new key to replace` : meta.placeholder, "aria-label": `${meta.name} API key`, maxlength: 400, spellcheck: "false" });
    const save = el("button", { class: "ghost-btn", type: "submit", text: provider.connected ? "Replace" : "Connect" });
    const form = el("form", { class: "folder-form assistant-key" }, [input, save]);
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      run(save, async () => { changed(await saveKey(provider.id, input.value)); toast(`${meta.name} connected`); });
    };
    const remove = provider.connected ? el("button", { class: "folder-action danger", type: "button", text: "Disconnect", onclick: (event) => run(event.currentTarget, async () => changed(await saveKey(provider.id, null))) }) : null;
    return el("div", { class: "assistant-row" }, [el("strong", { text: meta.name }), el("p", { class: "hint", text: meta.note }), form, remove]);
  };

  const localSection = (data) => [
    el("h3", { text: "Let your own AI program use your boards" }),
    el("p", { class: "hint", text: "Claude, Cursor and others can read and change the boards on this computer, with the subscription you already have. You see every change at once, and can tell it to undo." }),
    recipePicker(data),
    el("p", { class: "hint", text: EXAMPLES }),
  ];

  const tokenSection = (data) => {
    const name = el("input", { class: "folder-input", placeholder: "Name, for example ChatGPT", "aria-label": "Connection name", maxlength: 60, required: true });
    const create = el("button", { class: "ghost-btn", type: "submit", text: "Create connection" });
    const form = el("form", { class: "folder-form", onsubmit: (event) => {
      event.preventDefault();
      run(create, async () => { const result = await api("/api/connections/tokens", { method: "POST", body: { name: name.value } }); fresh = result.created; changed(result); });
    } }, [name, create]);
    const list = data.tokens.map((token) => el("div", { class: "assistant-token" }, [
      el("span", {}, [el("strong", { text: token.name }), el("small", { text: ` · last used ${when(token.lastUsedAt)}` })]),
      el("button", { class: "folder-action danger", type: "button", text: "Revoke", onclick: (event) => run(event.currentTarget, async () => { if (fresh?.id === token.id) fresh = null; changed(await api(`/api/connections/tokens/${token.id}`, { method: "DELETE" })); }) }),
    ]));
    const reveal = fresh ? el("div", { role: "status" }, [
      el("strong", { text: `“${fresh.name}” is ready. Copy it now; it is shown only once.` }),
      recipePicker(data, fresh.token),
      el("p", { class: "hint", text: EXAMPLES }),
    ]) : null;
    return [el("h3", { text: "Connect your own assistant" }),
      el("p", { class: "hint", text: "Let ChatGPT, Claude, Cursor or any MCP client read and edit the boards you can open, using your own subscription. It cannot see other people's folders." }),
      form, reveal, ...list];
  };

  function render(data) {
    root.replaceChildren(
      el("h3", { text: "Your assistants" }),
      el("p", { class: "hint", text: `Use your own API key for the assistant panel. Keys are stored encrypted on ${data.program ? "this computer" : "the server"} and only used for your requests.` }),
      ...data.providers.map((provider) => providerRow(data, provider)),
      ...(data.program ? localSection(data) : tokenSection(data)),
    );
  }

  root.append(el("p", { class: "hint", text: "Loading…" }));
  api("/api/connections").then(render).catch((issue) => root.replaceChildren(el("p", { class: "form-error", text: issue.message })));
  return root;
}
