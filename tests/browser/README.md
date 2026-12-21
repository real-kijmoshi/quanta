# Browser checks

Run by hand against a throwaway server, never a real workspace:

    QUANTA_HOME=$(mktemp -d) quanta start --no-open --port 4601
    npm install --no-save playwright-core      # needs Chrome installed, or CHROMIUM=1 for Playwright's own
    node tests/browser/session-tools.mjs <folder for screenshots> 4601

- `guest-on-network.mjs`: open, share on Wi-Fi, a guest joins by invite link.
- `internet-link.mjs`: the same through a real internet link, then proves the link is dead.
- `session-tools.mjs`: timer, voting, reactions, laser and spotlight between two people.
- `together.mjs`: two people typing in one table and one kanban at the same moment, undo, and the keyboard in tables.
- `view-only-guest.mjs`: a "Can view" link shows live edits and offers no editing tools.
- `code-cards.mjs`: JavaScript and Python cards under the app's security rules, and edits from a slow clock. `PYODIDE=1` also tries Python in the browser.
- `hostile-cards.mjs`: cards that try to smuggle script into somebody else's page.
