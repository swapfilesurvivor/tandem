# Install Tandem (Linux)

1. Check whether the command exists:

   ```bash
   command -v tandem-browser && tandem-browser status
   ```

2. If `tandem-browser` is missing, ask the user to install Tandem: download the
   AppImage from the project's releases page, make it executable, and run it
   once. On first launch Tandem links `tandem-browser` into `~/.local/bin` and
   installs this Skill into `~/.agents/skills/tandem-browser`.

3. If `tandem-browser status` says the browser is not running, ask the user to
   open Tandem, or start it yourself with `tandem-browser open`, then retry.

Do not download or run installers yourself without the user's approval.
