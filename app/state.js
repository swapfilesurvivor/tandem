// Spaces, tabs and profiles: the browser's model, independent of the UI.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

export class EgoError extends Error {
  constructor(message, code) {
    super(message);
    this.error_code = code;
  }
}

export class State extends EventEmitter {
  constructor(dir) {
    super();
    this.dir = dir;
    this.file = path.join(dir, "state.json");
    this.nextSpaceId = 1;
    this.spaces = new Map(); // id -> Space
    this.profiles = [{ id: "Default", name: "Personal" }];
    this.defaultProfileId = "Default";
    this.activeSpaceId = null; // the Space the user is looking at
    this.storageAllow = []; // sites that get storage access without a prompt
    this.signInAllow = []; // sites where agents may press "Sign in with ..." (Auto sign-in)
    this.sitePermissions = {}; // site -> {permission: "allow" | "block"}: what the person decided, so it isn't asked again
    this.reportTo = ""; // who gets bug reports; kept on this computer only
    this.load();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(data.profiles) && data.profiles.length) this.profiles = data.profiles;
      if (data.defaultProfileId) this.defaultProfileId = data.defaultProfileId;
      this.nextSpaceId = data.nextSpaceId || 1;
      if (Array.isArray(data.signInAllow)) this.signInAllow = data.signInAllow.filter((h) => typeof h === "string");
      if (typeof data.reportTo === "string") this.reportTo = data.reportTo;
      if (Array.isArray(data.storageAllow)) this.storageAllow = data.storageAllow.filter((h) => typeof h === "string");
      for (const [site, decided] of Object.entries(data.sitePermissions || {})) {
        const good = Object.entries(decided || {}).filter(([, d]) => d === "allow" || d === "block");
        if (good.length) this.sitePermissions[site] = Object.fromEntries(good);
      }
      this.saved = data.spaces || [];
    } catch {
      this.saved = [];
    }
  }

  save() {
    const spaces = [...this.spaces.values()]
      .filter((s) => s.ownership === "user" || s.borrowed) // the person's own, also while an agent uses it
      .map((s) => ({
        id: s.id,
        name: s.name,
        profileId: s.profileId,
        createdBy: s.createdBy,
        urls: s.tabs.map((t) => t.url()).filter((u) => u && !u.startsWith("devtools:")),
        active: s.tabs.indexOf(s.activeTab),
      }));
    const data = {
      profiles: this.profiles,
      defaultProfileId: this.defaultProfileId,
      nextSpaceId: this.nextSpaceId,
      storageAllow: this.storageAllow,
      signInAllow: this.signInAllow,
      sitePermissions: this.sitePermissions,
      reportTo: this.reportTo,
      spaces,
    };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file + ".tmp", JSON.stringify(data, null, 2));
    fs.renameSync(this.file + ".tmp", this.file);
  }

  listProfiles() {
    return {
      profiles: this.profiles.map((p) => ({
        id: p.id,
        name: p.name,
        isDefault: p.id === this.defaultProfileId,
      })),
    };
  }

  resolveProfile(profileId) {
    if (!profileId || profileId === "default") return this.defaultProfileId;
    if (!this.profiles.some((p) => p.id === profileId)) {
      throw new EgoError("Profile not found", "EGO_PROFILE_NOT_FOUND");
    }
    return profileId;
  }

  addProfile(name) {
    let n = 2;
    while (this.profiles.some((p) => p.id === `Profile ${n}`)) n++;
    const profile = { id: `Profile ${n}`, name: name || `Profile ${n}` };
    this.profiles.push(profile);
    this.save();
    this.emit("changed");
    return profile;
  }

  createSpace({ name, profileId, createdBy, id }) {
    const space = {
      id: id ?? this.nextSpaceId++,
      name,
      createdBy,
      ownership: createdBy,
      profileId: this.resolveProfile(profileId),
      tabs: [],
      activeTab: null,
      agentState: "",
      control: createdBy === "agent" ? "agent" : "user", // who drives it now (see control.js)
      controlReason: null,
    };
    if (space.id >= this.nextSpaceId) this.nextSpaceId = space.id + 1;
    this.spaces.set(space.id, space);
    this.emit("changed");
    return space;
  }

  getSpace(id) {
    const space = this.spaces.get(id);
    if (!space) throw new EgoError(`Task space not found: ${id}`, "EGO_TASK_SPACE_NOT_FOUND");
    return space;
  }

  describeSpace(space) {
    return { taskId: space.name, id: space.id, name: space.name };
  }

  listTaskSpaces() {
    return {
      taskSpaces: [...this.spaces.values()].map((s) => {
        const profile = this.profiles.find((p) => p.id === s.profileId);
        return {
          taskId: s.name,
          id: s.id,
          name: s.name,
          createdBy: s.createdBy,
          // "agentDelegatedToUser": the agent's Space, with the person in control (or just handed back)
          ownership: s.ownership === "agent" && (s.control !== "agent" || s.returned) ? "agentDelegatedToUser" : s.ownership,
          profileId: s.profileId,
          profileName: profile?.name,
          // what the person has open is not for agents
          recentTabTitles: s.ownership === "agent" && s.control === "agent" ? s.tabs.slice(-5).map((t) => t.title()) : [],
        };
      }),
    };
  }
}
