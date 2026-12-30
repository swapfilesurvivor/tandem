# Tandem

A browser that one person shares with AI agents. These are the words for who works where, and who is in control.

## Language

### Spaces

**Space**:
A set of tabs with its own entry in the sidebar. It belongs either to the **Person** or to an **Agent**.
_Avoid_: Task space, workspace, window

**Agent Space**:
A **Space** that belongs to an **Agent**, which works there apart from the **Person**'s tabs.
_Avoid_: Session, sandbox

**Person**:
The human who uses Tandem. Only the **Person** can press **Take over** and **Hand back**, or answer a **Claim**.
_Avoid_: User, owner

**Agent**:
An AI program that works in an **Agent Space**, whichever way it is connected.
_Avoid_: Client, bot

### Control

**Control**:
Who may act in an **Agent Space** right now: the **Agent** or the **Person**, never both. An **Agent** without **Control** sees nothing of the pages.
_Avoid_: Ownership, lock

**Take over**:
The **Person** takes **Control** of an **Agent Space**.
_Avoid_: Interrupt, pause

**Hand off**:
The **Agent** gives **Control** to the **Person**, for a step only they can do.
_Avoid_: Take over, finish

**Hand back**:
The **Person** returns **Control** to the **Agent**. It is the only way **Control** returns after a **Take over** or a **Hand off**.
_Avoid_: Take back, resume

**Claim**:
An **Agent**'s request to work in a **Space** that belongs to the **Person**, who allows or refuses it each time.
_Avoid_: Take over, attach

**Finish**:
The **Agent** ends its work in an **Agent Space**. The pages it keeps become the **Person**'s, and the rest close.
_Avoid_: Complete, hand off

**Auto sign-in**:
The **Person**'s permission, per site, for **Agents** to press sign-in buttons there and use an account that is already signed in. It never covers passwords, codes or CAPTCHAs.
_Avoid_: Auto approve, auto login

**Site permission**:
The **Person**'s lasting answer for one site about location, notifications, camera, microphone and the like: Always allow or Always block. It holds in every **Space**.
_Avoid_: Permission rule, whitelist

**Saved password**:
A username and password the **Person** keeps in Tandem for one site. The **Person** picks who may sign in with it: only they, all **Agents**, or chosen ones. An **Agent** signs in with it but is never shown it.
_Avoid_: Credential, login (that is an imported cookie)

**Agent ID**:
The name and secret key the **Person** makes for an **Agent**, so that Tandem knows it is that one.
_Avoid_: Token, API key

### Working on a page

**Outcome**:
What an **Agent** is told after an action: whether it worked, what changed, and what is on screen.
_Avoid_: Response, state

**Snapshot**:
A page written as an outline, one element per line.
_Avoid_: Screenshot, page dump

**Ref**:
The number a **Snapshot** gives an element so that an **Agent** can act on it.
_Avoid_: Id, index
