//! Help text. Kept close to the 0.14 wording.
use crate::config::DEFAULT_PORT;

fn table(rows: &[(&str, &str)]) -> String {
    rows.iter()
        .map(|(left, right)| format!("  {:<30}{}", left, right).trim_end().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn help() -> String {
    format!(
        "Quanta {} - whiteboard and notebook for maths, physics, and code

Usage: quanta [command] [options]

Running:
{}

Defaults:
{}

More:
{}

Options:
{}

Examples:
{}

Exit codes:
{}

\"start\", \"share\" and \"tunnel\" still work as commands. Environment variables
such as ANTHROPIC_API_KEY or QUANTA_AI_PROVIDER are listed in the README.",
        crate::VERSION,
        table(&[
            ("quanta", "Start in the background and open the dashboard"),
            ("quanta --tunnel", "...and share it over the internet (free, no account)"),
            ("quanta --share", "...and share it on your local network"),
            ("ui", "Open the dashboard without starting anything"),
            ("stop", "Stop the background workspace"),
            ("restart", "Stop, then start again with the same options"),
            ("status", "Is it running? Prints its links"),
            ("open", "Open the running workspace in your browser"),
            ("logs [-f]", "Show the background log (-f keeps following)"),
        ]),
        table(&[
            ("config", "Show saved defaults"),
            ("config mode <m>", "local | share | tunnel  (what plain `quanta` starts)"),
            ("config open <on|off>", "Open the browser on start"),
            ("config port <n>", "Default port"),
            ("config autoupdate <on|off>", "Install new releases when Quanta starts (default on)"),
        ]),
        table(&[
            ("update [--check]", "Install the latest release (keeps your boards)"),
            ("uninstall [--yes] [--dry-run]", "Remove Quanta; keep boards and settings"),
            ("setup", "Interactive server setup on Linux, with accounts and HTTPS"),
            ("backup [dir]", "Save a verified copy of your boards"),
            ("backup --verify <dir>", "Check a backup directory"),
            ("reset-password <email>", "Hosted mode only: set a new password (stop the server first)"),
            ("mcp", "For AI programs that start their tools themselves, such as Claude Desktop"),
            ("doctor", "Check the install, data folder, and optional tools"),
            ("version", "Print the version"),
            ("help [command]", "Help for one command (same as <command> --help)"),
        ]),
        table(&[
            ("-t, --tunnel", "Share over the internet (cloudflared is downloaded if missing)"),
            ("-s, --share", "Share on your local network"),
            ("-l, --local", "Only this computer (overrides a saved default)"),
            ("-f, --foreground", "Run in this terminal instead of the background (Ctrl+C stops)"),
            ("-o, --open / --no-open", "Open (or don't open) the browser"),
            ("-p, --port <n>", &format!("Port (default {DEFAULT_PORT})")),
            ("-d, --data <dir>", "Data folder (default ~/.quanta/data)"),
            ("    --no-ui", "Print the links and exit instead of opening the dashboard"),
            ("-v, --version", "Print the version"),
            ("-h, --help", "Show help"),
        ]),
        table(&[
            ("quanta --share --no-open", "Share on your network without opening a browser"),
            ("quanta -p 5000 -d ./boards", "Use another port and data folder"),
            ("quanta restart --tunnel", "Switch a running workspace to a public address"),
            ("quanta logs -f", "Follow the background log"),
            ("quanta backup ./my-backup", "Copy and verify your boards"),
        ]),
        table(&[
            ("0", "Success"),
            ("1", "Something failed (port in use, data folder, server did not start)"),
            ("2", "Wrong usage: unknown command or option, missing or invalid value"),
            ("3", "The workspace is not running (status, open, restart)"),
        ]),
    )
}

pub const SETUP_HELP: &str = "Usage: quanta setup [--directory PATH] [--domain DOMAIN --email EMAIL --yes]

Interactive Linux server setup with accounts and automatic HTTPS.
Asks for your domain and owner email, installs Docker if needed, and pulls published images.
--directory PATH  Configuration directory (default ~/.quanta/server)
--domain DOMAIN   Public hostname (for example board.example.com)
--email EMAIL     Owner's sign-in email
--yes             Accept the plan without prompting (requires domain and email on first setup)

Run this command on your Linux server with a domain pointing at it.";

fn start_options() -> String {
    table(&[
        ("-l, --local", "Only this computer"),
        ("-s, --share", "Share on your local network"),
        ("-t, --tunnel", "Share over the internet"),
        ("-p, --port <n>", "Port"),
        ("-d, --data <dir>", "Data folder"),
        ("-f, --foreground", "Run in this terminal"),
        ("-o, --open / --no-open", "Open (or don't open) the browser"),
        ("    --no-ui", "Print the links instead of opening the dashboard"),
    ])
}

pub fn help_for(topic: &str) -> Option<String> {
    if topic == "setup" {
        return Some(SETUP_HELP.to_string());
    }
    let (usage, about, options) = match topic {
        "start" => (
            "quanta [start] [options]",
            "Start the workspace. In a terminal this also opens the dashboard.",
            Some(start_options()),
        ),
        "share" => (
            "quanta share [options]",
            "Start and share on your local network (same as quanta --share).",
            Some(start_options()),
        ),
        "tunnel" => (
            "quanta tunnel [options]",
            "Start and share over the internet (same as quanta --tunnel).",
            Some(start_options()),
        ),
        "ui" | "dashboard" => (
            "quanta ui",
            "Open the dashboard without starting anything: status, links, modes, logs, settings\nand updates. Needs an interactive terminal.",
            None,
        ),
        "stop" => ("quanta stop", "Stop the background workspace.", None),
        "restart" => (
            "quanta restart [options]",
            "Stop, then start again with the same mode, port and data folder; options change them.\nExits 3 when the workspace is not running.",
            Some(start_options()),
        ),
        "status" => (
            "quanta status",
            "Say whether the workspace is running and print its links.\nExits 3 when it is not running.",
            None,
        ),
        "open" => (
            "quanta open",
            "Open the running workspace in its window or browser.\nExits 3 when it is not running.",
            None,
        ),
        "logs" => ("quanta logs [-f]", "Show the end of the background log. -f keeps following.", None),
        "mcp" => (
            "quanta mcp",
            "Speak MCP over standard input and output, for AI programs that start their tools\nthemselves, such as Claude Desktop. Starts Quanta when it is not running.\nSettings > Assistant in Quanta shows what to paste where.",
            None,
        ),
        "config" => (
            "quanta config [mode|open|port|autoupdate <value>]",
            "Show or change saved defaults.",
            None,
        ),
        "update" => (
            "quanta update [--check] [--force]",
            "Install the latest release. Boards are kept and a running workspace restarts.\n--check only reports; --force reinstalls.",
            None,
        ),
        "uninstall" => (
            "quanta uninstall [--yes] [--dry-run]",
            "Remove the app and its launcher; keep boards and settings.\n--dry-run previews; --yes skips the question.",
            None,
        ),
        "backup" => (
            "quanta backup [dir]\n       quanta backup --verify <dir>",
            "Save a verified copy of your boards, or check an existing one.",
            None,
        ),
        "reset-password" => (
            "quanta reset-password <email>",
            "Hosted mode only: set a new password. Stop the server first.",
            None,
        ),
        "doctor" => ("quanta doctor", "Check the install, the data folder and optional tools.", None),
        "version" => ("quanta version", "Print the version (same as -v, --version).", None),
        "help" => ("quanta help [command]", "Show help.", None),
        _ => return None,
    };
    match options {
        Some(options) => Some(format!("Usage: {usage}\n\n{about}\n\nOptions:\n{options}")),
        None => Some(format!("Usage: {usage}\n\n{about}")),
    }
}
