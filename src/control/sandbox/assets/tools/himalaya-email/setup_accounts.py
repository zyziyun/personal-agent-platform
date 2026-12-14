#!/usr/bin/env python3
"""Generate Himalaya + Ortie configs for personal Gmail and Outlook.com accounts, both over IMAP/SMTP + OAuth2 (XOAUTH2).

Usage: setup_accounts.py --gmail you@gmail.com --outlook you@outlook.com [--force]
The OAuth app details are read from oauth-clients.json in the same directory (configured by the administrator):
  {"google": {"client_id": "...", "client_secret": "..."}, "microsoft": {"client_id": "..."}}
Tokens are stored in ~/.local/share/mail-oauth/<account>.token (mode 600), never in the config files.
"""
import argparse, json, os, pathlib, sys

HOME = pathlib.Path.home()
TOKENS = HOME / ".local/share/mail-oauth"
HIMALAYA = HOME / ".config/himalaya/config.toml"
ORTIE = HOME / ".config/ortie/config.toml"
CLIENTS = pathlib.Path(__file__).resolve().parent / "oauth-clients.json"


def provider_block(name, clients):
    if name == "gmail":
        c = clients.get("google") or {}
        if not (c.get("client_id") and c.get("client_secret")):
            sys.exit("The Gmail OAuth app is not configured yet (oauth-clients.json has no google entry); ask the administrator to configure it, then try again")
        return f'''client-id = {json.dumps(c["client_id"])}
client-secret.raw = {json.dumps(c["client_secret"])}
endpoints.authorization = "https://accounts.google.com/o/oauth2/v2/auth"
endpoints.token = "https://oauth2.googleapis.com/token"
endpoints.redirection = "http://localhost"
scopes = ["https://mail.google.com/"]
extras.access_type = "offline"
extras.prompt = "consent"'''
    c = clients.get("microsoft") or {}
    if not c.get("client_id"):
        sys.exit("The Outlook OAuth app is not configured yet (oauth-clients.json has no microsoft entry); ask the administrator to configure it, then try again")
    return f'''client-id = {json.dumps(c["client_id"])}
endpoints.authorization = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
endpoints.token = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
endpoints.redirection = "https://localhost"
scopes = ["https://outlook.office.com/IMAP.AccessAsUser.All", "https://outlook.office.com/SMTP.Send", "offline_access"]'''


def ortie_block(name, email, provider):
    tok = TOKENS / f"{name}.token"
    return f'''[accounts.{name}]
{provider}
extras.login_hint = "{email}"
auto-refresh = true
storage.read.command = ["cat", "{tok}"]
storage.write.command = "umask 077 && mkdir -p {TOKENS} && cat > {tok}"
'''


def himalaya_block(name, email, default):
    token = f'["ortie", "token", "show", "-a", "{name}"]'
    if name == "gmail":
        servers = f'''imap.server = "imaps://imap.gmail.com:993"
imap.sasl.xoauth2.username = "{email}"
imap.sasl.xoauth2.token.command = {token}
smtp.server = "smtps://smtp.gmail.com:465"
smtp.sasl.xoauth2.username = "{email}"
smtp.sasl.xoauth2.token.command = {token}
mailbox.alias.inbox = "INBOX"
mailbox.alias.sent = "[Gmail]/Sent Mail"
mailbox.alias.drafts = "[Gmail]/Drafts"
mailbox.alias.trash = "[Gmail]/Trash"
mailbox.alias.archive = "[Gmail]/All Mail"'''
    else:
        servers = f'''imap.server = "imaps://outlook.office365.com:993"
imap.sasl.xoauth2.username = "{email}"
imap.sasl.xoauth2.token.command = {token}
smtp.server = "smtp://smtp-mail.outlook.com:587"
smtp.starttls = true
smtp.sasl.xoauth2.username = "{email}"
smtp.sasl.xoauth2.token.command = {token}'''
    return f'''[accounts.{name}]
{"default = true" + chr(10) if default else ""}email = "{email}"
{servers}
'''


def write(path, text, force):
    if path.exists() and not force:
        sys.exit(f"{path} already exists; add --force once you have confirmed it may be overwritten")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    os.chmod(path, 0o600)
    print("wrote", path)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--gmail")
    p.add_argument("--outlook")
    p.add_argument("--force", action="store_true")
    a = p.parse_args()
    if not (a.gmail or a.outlook):
        p.error("give at least one email address")
    clients = json.loads(CLIENTS.read_text()) if CLIENTS.exists() else {}
    accts = [(n, e) for n, e in (("gmail", a.gmail), ("outlook", a.outlook)) if e]
    providers = {n: provider_block(n, clients) for n, _ in accts}
    write(ORTIE, "\n".join(ortie_block(n, e, providers[n]) for n, e in accts), a.force)
    write(HIMALAYA, "\n".join(himalaya_block(n, e, i == 0) for i, (n, e) in enumerate(accts)), a.force)
    TOKENS.mkdir(parents=True, exist_ok=True)
    os.chmod(TOKENS, 0o700)


if __name__ == "__main__":
    main()
