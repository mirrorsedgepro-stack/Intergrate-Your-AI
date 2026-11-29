# Nexus privacy policy

_Draft. Add the date it takes effect and a contact address before publishing it._

Nexus is a terminal and SSH client. It is made by the maintainers of
[mirrorsedgepro-stack/Intergrate-Your-AI](https://github.com/mirrorsedgepro-stack/Intergrate-Your-AI).

**We do not collect anything.** Nexus has no account, no analytics, no advertising and no servers run by us. We
receive no information about you or about what you do in the app.

**What stays on your device.** Your settings, the list of machines you add, the SSH keys Nexus makes, the host keys
of machines you have connected to, and a Tailscale credential if you enter one. On Android they are kept in the
app's private storage and are excluded from backups and device transfers. Uninstalling the app removes them.

**What leaves your device, and where it goes.** Only what is needed to do what you ask, sent directly to the place
you chose:

- **Your machines.** What you type, and files or images you paste, go over SSH to the machine you connected to.
  Team chat and pasted files are stored on that machine, not with us.
- **Tailscale**, if you use it: Nexus talks to the Tailscale service with the credential you gave it, to list and
  share your machines. Tailscale's own privacy policy applies.
- **A notification topic**, if you turn on phone alerts: the alert's title and a short excerpt of the session's
  output are sent to the address you entered (for example an ntfy topic).
- **GitHub**, for copies not installed from an app store: Nexus asks GitHub whether a newer version exists. GitHub
  sees the request's network address, as any website does.

**Permissions.** On Android, Nexus asks only for network access.

**Children.** Nexus is a tool for people who administer computers and is not directed at children.

**Changes.** Changes to this policy are published in the same repository.

**Contact.** _an email address, or_ https://github.com/mirrorsedgepro-stack/Intergrate-Your-AI/issues
