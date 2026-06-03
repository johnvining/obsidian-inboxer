import {
  App,
  FuzzySuggestModal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
} from "obsidian";

interface InboxerSettings {
  inboxFolder: string;
  sortBy: "name" | "mtime" | "ctime";
  sortOrder: "asc" | "desc";
  includeSubfolders: boolean;
  mergeSeparator: string;
}

const DEFAULT_SETTINGS: InboxerSettings = {
  inboxFolder: "Inbox",
  sortBy: "ctime",
  sortOrder: "asc",
  includeSubfolders: false,
  mergeSeparator: "\n\n---\n\n",
};

export default class InboxerPlugin extends Plugin {
  settings!: InboxerSettings;
  private statusBarItem!: HTMLElement;

  // Tracks the inbox file most recently visible in the active leaf. We auto-advance
  // when *this* file is deleted or moved out of the inbox by any means — including
  // built-in commands like "Delete current file" or "Move current file to another
  // folder", which complete asynchronously and outside our control flow.
  private lastActiveInboxFile: string | null = null;

  async onload() {
    await this.loadSettings();

    this.statusBarItem = this.addStatusBarItem();

    this.addCommand({
      id: "start-inbox-session",
      name: "Start inbox session (open first note)",
      callback: () => this.startSession(),
    });

    this.addCommand({
      id: "next-inbox-note",
      name: "Skip to next inbox note",
      callback: () => this.advanceTo(1),
    });

    this.addCommand({
      id: "previous-inbox-note",
      name: "Previous inbox note",
      callback: () => this.advanceTo(-1),
    });

    this.addCommand({
      id: "merge-current-note",
      name: "Merge current note into another note…",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.promptMerge(file);
        return true;
      },
    });

    this.addSettingTab(new InboxerSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file && this.isInInbox(file)) {
          this.lastActiveInboxFile = file.path;
        }
        this.updateStatusBar();
      }),
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file.path === this.lastActiveInboxFile) {
          this.lastActiveInboxFile = null;
          void this.openNextAfter(file.path);
        }
        this.updateStatusBar();
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (oldPath === this.lastActiveInboxFile) {
          if (file instanceof TFile && this.isInInbox(file)) {
            // Renamed within the inbox — keep tracking it; don't advance.
            this.lastActiveInboxFile = file.path;
          } else {
            // Moved out of the inbox — advance.
            this.lastActiveInboxFile = null;
            void this.openNextAfter(oldPath);
          }
        }
        this.updateStatusBar();
      }),
    );

    this.registerEvent(this.app.vault.on("create", () => this.updateStatusBar()));
    this.app.workspace.onLayoutReady(() => this.updateStatusBar());
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }

  private getInboxFiles(): TFile[] {
    const folder = this.app.vault.getAbstractFileByPath(this.settings.inboxFolder);
    if (!(folder instanceof TFolder)) return [];
    const files: TFile[] = [];
    const collect = (f: TFolder) => {
      for (const child of f.children) {
        if (child instanceof TFile) files.push(child);
        else if (this.settings.includeSubfolders && child instanceof TFolder) collect(child);
      }
    };
    collect(folder);
    return this.sortFiles(files);
  }

  private sortFiles(files: TFile[]): TFile[] {
    const dir = this.settings.sortOrder === "asc" ? 1 : -1;
    return files.sort((a, b) => {
      switch (this.settings.sortBy) {
        case "name":
          return a.name.localeCompare(b.name) * dir;
        case "mtime":
          return (a.stat.mtime - b.stat.mtime) * dir;
        case "ctime":
        default:
          return (a.stat.ctime - b.stat.ctime) * dir;
      }
    });
  }

  private isInInbox(file: TAbstractFile): boolean {
    const inbox = this.settings.inboxFolder;
    if (!inbox) return false;
    if (this.settings.includeSubfolders) {
      return file.path === inbox || file.path.startsWith(inbox + "/");
    }
    return file.parent?.path === inbox;
  }

  private updateStatusBar() {
    const files = this.getInboxFiles();
    const active = this.app.workspace.getActiveFile();
    if (active && this.isInInbox(active)) {
      const idx = files.findIndex((f) => f.path === active.path);
      if (idx >= 0) {
        this.statusBarItem.setText(`Inbox: ${idx + 1}/${files.length}`);
        return;
      }
    }
    this.statusBarItem.setText(files.length > 0 ? `Inbox: ${files.length}` : "");
  }

  async startSession() {
    const files = this.getInboxFiles();
    if (files.length === 0) {
      new Notice(`Inbox folder "${this.settings.inboxFolder}" is empty or missing.`);
      return;
    }
    await this.app.workspace.getLeaf().openFile(files[0]);
  }

  async advanceTo(direction: 1 | -1) {
    const files = this.getInboxFiles();
    if (files.length === 0) {
      new Notice("Inbox is empty.");
      return;
    }
    const current = this.app.workspace.getActiveFile();
    let target: TFile = files[0];
    if (current) {
      const idx = files.findIndex((f) => f.path === current.path);
      if (idx >= 0) {
        const nextIdx = (idx + direction + files.length) % files.length;
        target = files[nextIdx];
      }
    }
    await this.app.workspace.getLeaf().openFile(target);
  }

  /** Open whatever inbox file comes next after `originalPath` was removed. */
  private async openNextAfter(originalPath: string) {
    const remaining = this.getInboxFiles().filter((f) => f.path !== originalPath);
    if (remaining.length === 0) {
      new Notice("Inbox is empty.");
      return;
    }
    await this.app.workspace.getLeaf().openFile(remaining[0]);
  }

  private async promptMerge(file: TFile) {
    new NoteSuggestModal(this.app, file, async (target) => {
      const oldPath = file.path;
      try {
        const sourceContent = await this.app.vault.read(file);
        const targetContent = await this.app.vault.read(target);
        const sep = this.settings.mergeSeparator;
        const tail = targetContent.endsWith("\n") ? "" : "\n";
        await this.app.vault.modify(target, targetContent + tail + sep + sourceContent);
        await this.app.fileManager.trashFile(file);
        new Notice(`Merged into "${target.basename}"`);
        // The vault 'delete' event handler will auto-advance, but only if the
        // merged file was the tracked active file. If it wasn't, advance now.
        if (oldPath !== this.lastActiveInboxFile) {
          await this.openNextAfter(oldPath);
        }
      } catch (err) {
        new Notice(`Merge failed: ${(err as Error).message}`);
      }
    }).open();
  }
}

class NoteSuggestModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private exclude: TFile,
    private onChoose: (file: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder("Merge into note…");
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((f) => f.path !== this.exclude.path);
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

class InboxerSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: InboxerPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Inbox folder")
      .setDesc("Path of the folder containing notes to process.")
      .addText((text) =>
        text
          .setPlaceholder("Inbox")
          .setValue(this.plugin.settings.inboxFolder)
          .onChange(async (value) => {
            this.plugin.settings.inboxFolder = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Include subfolders")
      .setDesc("Process notes in subfolders of the inbox as well.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.includeSubfolders).onChange(async (value) => {
          this.plugin.settings.includeSubfolders = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl).setName("Sort by").addDropdown((dd) =>
      dd
        .addOption("ctime", "Created time")
        .addOption("mtime", "Modified time")
        .addOption("name", "Name")
        .setValue(this.plugin.settings.sortBy)
        .onChange(async (value) => {
          this.plugin.settings.sortBy = value as InboxerSettings["sortBy"];
          await this.plugin.saveSettings();
        }),
    );

    new Setting(containerEl).setName("Sort order").addDropdown((dd) =>
      dd
        .addOption("asc", "Ascending (oldest first)")
        .addOption("desc", "Descending (newest first)")
        .setValue(this.plugin.settings.sortOrder)
        .onChange(async (value) => {
          this.plugin.settings.sortOrder = value as InboxerSettings["sortOrder"];
          await this.plugin.saveSettings();
        }),
    );

    new Setting(containerEl)
      .setName("Merge separator")
      .setDesc("Inserted between the target note and merged content.")
      .addText((text) =>
        text.setValue(this.plugin.settings.mergeSeparator).onChange(async (value) => {
          this.plugin.settings.mergeSeparator = value;
          await this.plugin.saveSettings();
        }),
      );

    containerEl.createEl("h3", { text: "Hotkey setup" });
    const help = containerEl.createEl("div");
    help.createEl("p", {
      text: "Inboxer auto-advances when the active inbox file is deleted, moved, or merged. Bind hotkeys to these built-in Obsidian commands and they will trigger an advance automatically:",
    });
    const list = help.createEl("ul");
    list.createEl("li", { text: "Delete current file  (uses your confirm-delete setting)" });
    list.createEl("li", { text: "Move current file to another folder" });
    list.createEl("li", { text: "Edit file title  (rename inline; stays on the file)" });
    help.createEl("p", {
      text: "Then bind the Inboxer commands for: Start inbox session, Skip to next inbox note, Previous inbox note, and Merge current note into another note.",
    });
  }
}
