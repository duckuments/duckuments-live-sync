import { Plugin, TFile, Notice, type TAbstractFile } from "obsidian";
import {
  DEFAULT_SETTINGS,
  type LiveSyncSettings,
  type RemoteVault,
  getDefaultVault,
} from "./settings";
import { SyncEngine, type SyncStatus } from "./sync/engine";
import { putPublicNote } from "./api/routes";
import { BASE_URL, ensureSlug, titleOf } from "./share";
import { VaultChooserModal } from "./ui/VaultChooserModal";
import { DuckumentsSettingTab } from "./ui/SettingsTab";
import { LogView, LOG_VIEW_TYPE } from "./ui/LogView";
import { logger } from "./log";

// Sensitive vault fields live in Obsidian's SecretStorage (OS keychain), never
// in data.json. We persist only id + name; the rest is read back on load.
const SECRET_KEYS = [
  "couchURI",
  "username",
  "password",
  "dbName",
  "passphrase",
] as const;
const secretId = (vaultId: string): string => `duckuments-vault-${vaultId}`;

function pickSecrets(v: RemoteVault): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of SECRET_KEYS) out[k] = v[k];
  return out;
}

function stripSecrets(v: RemoteVault): RemoteVault {
  const out = { ...v };
  for (const k of SECRET_KEYS) out[k] = "";
  return out;
}

function hasPlaintextSecret(v: RemoteVault): boolean {
  return SECRET_KEYS.some((k) => v[k] !== "");
}

const STATUS: Record<SyncStatus, { icon: string; cls: string; label: string }> =
  {
    off: { icon: "⊘", cls: "", label: "LiveSync idle" },
    synced: {
      icon: "✓",
      cls: "duckuments-status-ok",
      label: "All changes synced",
    },
    dirty: {
      icon: "↑",
      cls: "duckuments-status-dirty",
      label: "Local changes not pushed",
    },
    syncing: { icon: "↻", cls: "", label: "Syncing…" },
    error: { icon: "✗", cls: "duckuments-status-error", label: "Sync error" },
  };
const STATUS_CLASSES = Object.values(STATUS)
  .map((s) => s.cls)
  .filter(Boolean);

export default class DuckumentsLiveSync extends Plugin {
  settings!: LiveSyncSettings;
  engine!: SyncEngine;
  private statusEl!: HTMLElement;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.statusEl = this.addStatusBarItem();
    this.engine = new SyncEngine(
      this.app,
      this.settings,
      // persist seq without saveSettings() — that would restart live sync.
      () => this.persist(),
      (s, m) => this.renderStatus(s, m),
    );
    this.renderStatus("off");

    this.addSettingTab(new DuckumentsSettingTab(this.app, this));
    this.registerView(LOG_VIEW_TYPE, (leaf) => new LogView(leaf));

    this.addCommand({
      id: "show-logs",
      name: "Show logs",
      callback: () => this.showLogs(),
    });
    this.addCommand({
      id: "push",
      name: "Push: send local changes to the default remote",
      callback: () => this.withDefault((v) => this.engine.pushTo(v)),
    });
    this.addCommand({
      id: "pull",
      name: "Pull: get changes from the default remote",
      callback: () => this.withDefault((v) => this.engine.pullFrom(v)),
    });
    this.addCommand({
      id: "push-from",
      name: "Push from… (choose remote vault)",
      callback: () => this.chooseThen("Push", (v) => this.engine.pushTo(v)),
    });
    this.addCommand({
      id: "pull-from",
      name: "Pull from… (choose remote vault)",
      callback: () => this.chooseThen("Pull", (v) => this.engine.pullFrom(v)),
    });
    this.addCommand({
      id: "toggle-live",
      name: "Toggle live sync",
      callback: () => this.toggleLive(),
    });
    this.addCommand({
      id: "copy-public-link",
      name: "Copy public link for the active note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) this.run(this.copyPublicLink(file));
        return true;
      },
    });

    // Register vault events after layout is ready so the initial file scan
    // doesn't fire a storm of "create" events.
    this.app.workspace.onLayoutReady(async () => {
      // Pull credentials out of the keychain before the engine connects.
      await this.hydrateSecrets();
      this.registerVaultEvents();
      void this.engine.configure(
        getDefaultVault(this.settings),
        this.settings.liveSync,
      );
      if (this.settings.syncOnStartup)
        void this.withDefault((v) => this.engine.pullFrom(v));
    });
  }

  onunload(): void {
    this.engine?.destroy();
  }

  private registerVaultEvents(): void {
    const upsert = (f: TAbstractFile) => {
      if (f instanceof TFile) this.run(this.engine.handleUpsert(f));
    };
    this.registerEvent(this.app.vault.on("create", upsert));
    this.registerEvent(this.app.vault.on("modify", upsert));
    this.registerEvent(
      this.app.vault.on("delete", (f) =>
        this.run(this.engine.handleDelete(f.path)),
      ),
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (f instanceof TFile) this.run(this.engine.handleRename(f, oldPath));
      }),
    );
  }

  private run(p: Promise<unknown>): void {
    p.catch((e) => {
      logger.log("ERROR: " + String(e));
      new Notice("LiveSync: " + String(e));
    });
  }

  private async showLogs(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(LOG_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: LOG_VIEW_TYPE, active: true });
    }
    void workspace.revealLeaf(leaf);
  }

  private async withDefault(
    fn: (v: RemoteVault) => Promise<unknown>,
  ): Promise<void> {
    const v = getDefaultVault(this.settings);
    if (!v) {
      new Notice("No remote configured. Add one in settings.");
      return;
    }
    try {
      await fn(v);
    } catch (e) {
      logger.log("ERROR: " + String(e));
      new Notice("LiveSync: " + String(e));
    }
  }

  private chooseThen(
    action: string,
    fn: (v: RemoteVault) => Promise<unknown>,
  ): void {
    if (!this.settings.vaults.length) {
      new Notice("No remotes configured. Add one in settings.");
      return;
    }
    new VaultChooserModal(this.app, this.settings.vaults, action, (v) =>
      this.run(fn(v)),
    ).open();
  }

  private async copyPublicLink(file: TFile): Promise<void> {
    const v = getDefaultVault(this.settings);
    if (!v) {
      new Notice("No remote configured. Add one in settings.");
      return;
    }
    // Pull first so we publish the latest remote content, not a stale local copy.
    await this.engine.pullFrom(v);
    const original = await this.app.vault.read(file);
    const { slug, text } = ensureSlug(original);
    // Persist the slug in the note so re-publishing keeps the same link.
    if (text !== original) await this.app.vault.modify(file, text);
    await putPublicNote(v, slug, {
      markdown: text,
      title: titleOf(text, file.path),
      path: file.path,
    });
    const link = `${BASE_URL}/r/${slug}`;
    await navigator.clipboard.writeText(link);
    new Notice("Public link copied: " + link);
  }

  private async toggleLive(): Promise<void> {
    this.settings.liveSync = !this.settings.liveSync;
    await this.saveSettings();
    new Notice(
      "Live sync " + (this.settings.liveSync ? "enabled" : "disabled"),
    );
  }

  renderStatus(s: SyncStatus, msg?: string): void {
    const st = STATUS[s];
    this.statusEl.setText(`${st.icon} LiveSync`);
    this.statusEl.removeClasses(STATUS_CLASSES);
    if (st.cls) this.statusEl.addClass(st.cls);
    this.statusEl.setAttribute("aria-label", msg ?? st.label);
    this.statusEl.title = msg ?? st.label;
    if (msg || s === "error") logger.log(`[${s}] ${msg ?? st.label}`);
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<LiveSyncSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
  }

  // Read each vault's secrets from the keychain (and migrate any legacy
  // plaintext out of data.json). Called from onLayoutReady, not loadSettings:
  // app.secretStorage is guaranteed initialised by then, and nothing touches
  // credentials earlier (the engine only connects inside onLayoutReady).
  async hydrateSecrets(): Promise<void> {
    const ss = this.app.secretStorage;
    if (!ss) {
      // Shouldn't happen: manifest requires Obsidian 1.11+. Fail loudly rather
      // than silently leaving credentials in plaintext in data.json.
      const msg =
        "SecretStorage unavailable — credentials stay in data.json. Update Obsidian to 1.11+.";
      logger.log("ERROR: " + msg);
      new Notice("LiveSync: " + msg);
      return;
    }
    let migrated = 0;
    for (const v of this.settings.vaults) {
      const raw = ss.getSecret(secretId(v.id));
      if (raw) {
        try {
          Object.assign(v, JSON.parse(raw) as Partial<RemoteVault>);
        } catch {
          logger.log(
            `ERROR: corrupt secret for vault ${v.id}; re-enter its details in settings`,
          );
        }
      } else if (hasPlaintextSecret(v)) {
        migrated++; // legacy plaintext in data.json
      }
    }
    // Move any legacy plaintext secrets into the keychain and rewrite data.json.
    if (migrated > 0) {
      await this.persist();
      const msg = `Moved ${migrated} vault${migrated > 1 ? "s" : ""} from data.json into the OS keychain.`;
      logger.log(msg);
      new Notice("LiveSync: " + msg);
    }
  }

  // Store each vault's secrets in the keychain; persist only id + name to disk.
  private async persist(): Promise<void> {
    const ss = this.app.secretStorage;
    const vaults = this.settings.vaults.map((v) => {
      if (!ss) return v; // ponytail: no keychain -> keep creds rather than lose them; manifest makes this unreachable
      ss.setSecret(secretId(v.id), JSON.stringify(pickSecrets(v)));
      return stripSecrets(v);
    });
    await this.saveData({ ...this.settings, vaults });
  }

  async saveSettings(): Promise<void> {
    await this.persist();
    await this.engine?.configure(
      getDefaultVault(this.settings),
      this.settings.liveSync,
    );
  }
}
