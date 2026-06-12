import {
  App,
  FuzzySuggestModal,
  Modal,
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

  async onload() {
    await this.loadSettings();

    this.statusBarItem = this.addStatusBarItem();

    this.addCommand({
      id: "start-inbox-session",
      name: "Start inbox session",
      callback: () => this.startSession(),
    });

    this.addSettingTab(new InboxerSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => this.updateStatusBar());
    this.registerEvent(this.app.vault.on("create", () => this.updateStatusBar()));
    this.registerEvent(this.app.vault.on("delete", () => this.updateStatusBar()));
    this.registerEvent(this.app.vault.on("rename", () => this.updateStatusBar()));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }

  getInboxFiles(): TFile[] {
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

  private updateStatusBar() {
    const files = this.getInboxFiles();
    this.statusBarItem.setText(files.length > 0 ? `Inbox: ${files.length}` : "");
  }

  async startSession() {
    const files = this.getInboxFiles();
    if (files.length === 0) {
      new Notice(`Inbox folder "${this.settings.inboxFolder}" is empty or missing.`);
      return;
    }
    new InboxerModal(this.app, this, files[0]).open();
  }

  async mergeFile(file: TFile): Promise<void> {
    return new Promise((resolve) => {
      new NoteSuggestModal(this.app, file, async (target) => {
        try {
          const sourceContent = await this.app.vault.read(file);
          const targetContent = await this.app.vault.read(target);
          const sep = this.settings.mergeSeparator;
          const tail = targetContent.endsWith("\n") ? "" : "\n";
          await this.app.vault.modify(target, targetContent + tail + sep + sourceContent);
          await this.app.fileManager.trashFile(file);
          new Notice(`Merged into "${target.basename}"`);
          resolve();
        } catch (err) {
          new Notice(`Merge failed: ${(err as Error).message}`);
          resolve();
        }
      }).open();
    });
  }

  async moveFile(file: TFile): Promise<void> {
    return new Promise((resolve) => {
      new FolderSuggestModal(this.app, async (folder) => {
        try {
          await this.app.fileManager.renameFile(file, `${folder.path}/${file.name}`);
          new Notice(`Moved to "${folder.name}"`);
          resolve();
        } catch (err) {
          new Notice(`Move failed: ${(err as Error).message}`);
          resolve();
        }
      }).open();
    });
  }

  async deleteFile(file: TFile): Promise<void> {
    try {
      await this.app.fileManager.trashFile(file);
      new Notice(`Deleted "${file.basename}"`);
    } catch (err) {
      new Notice(`Delete failed: ${(err as Error).message}`);
    }
  }
}

class InboxerModal extends Modal {
  private currentFile: TFile | null = null;
  private files: TFile[] = [];
  private currentIndex: number = 0;
  private fileContentEl!: HTMLElement;
  private controlsEl!: HTMLElement;

  constructor(
    app: App,
    private plugin: InboxerPlugin,
    initialFile: TFile,
  ) {
    super(app);
    this.currentFile = initialFile;
    this.refreshFiles();
    this.currentIndex = this.files.findIndex((f) => f.path === initialFile.path);
  }

  onOpen() {
    this.titleEl.setText("Inbox Processor");

    const container = this.contentEl;
    container.addClass("inboxer-modal");
    container.style.width = "60vw";
    container.style.maxWidth = "700px";

    // Content area
    this.fileContentEl = container.createDiv("inboxer-content");
    this.fileContentEl.style.maxHeight = "50vh";
    this.fileContentEl.style.height = "400px";
    this.fileContentEl.style.overflow = "auto";
    this.fileContentEl.style.marginBottom = "20px";
    this.fileContentEl.style.padding = "10px";
    this.fileContentEl.style.border = "1px solid var(--divider-color)";
    this.fileContentEl.style.borderRadius = "4px";
    this.fileContentEl.style.backgroundColor = "var(--background-secondary)";

    // Controls area
    this.controlsEl = container.createDiv("inboxer-controls");

    // Keyboard shortcuts
    this.scope.register([], "n", () => {
      this.next();
      return false;
    });
    this.scope.register([], "p", () => {
      this.previous();
      return false;
    });
    this.scope.register([], "m", () => {
      this.merge();
      return false;
    });
    this.scope.register([], "o", () => {
      this.move();
      return false;
    });
    this.scope.register([], "d", () => {
      this.delete();
      return false;
    });

    this.render();
  }

  private refreshFiles() {
    this.files = this.plugin.getInboxFiles();
  }

  private async render() {
    this.refreshFiles();

    if (this.files.length === 0) {
      this.fileContentEl.empty();
      this.fileContentEl.createEl("div", {
        text: "You're done! Inbox is empty.",
        attr: { style: "text-align: center; padding: 40px; font-size: 18px;" },
      });
      this.renderControls();
      return;
    }

    // Find current file in refreshed list
    if (this.currentFile) {
      this.currentIndex = this.files.findIndex((f) => f.path === this.currentFile!.path);
      if (this.currentIndex === -1) {
        this.currentIndex = Math.min(this.currentIndex, this.files.length - 1);
        this.currentFile = this.files[this.currentIndex];
      }
    } else {
      this.currentFile = this.files[0];
      this.currentIndex = 0;
    }

    // Display file content
    this.fileContentEl.empty();
    const content = await this.app.vault.read(this.currentFile!);

    const header = this.fileContentEl.createDiv("inboxer-header");
    header.style.marginBottom = "10px";
    header.style.paddingBottom = "10px";
    header.style.borderBottom = "1px solid var(--divider-color)";

    header.createEl("div", {
      text: `${this.currentFile!.basename}`,
      attr: { style: "font-weight: bold; margin-bottom: 5px;" },
    });

    header.createEl("div", {
      text: `${this.currentIndex + 1} of ${this.files.length}`,
      attr: { style: "font-size: 12px; color: var(--text-muted);" },
    });

    const contentDiv = this.fileContentEl.createDiv("inboxer-file-content");
    contentDiv.createEl("pre", { text: content });
    contentDiv.style.fontSize = "12px";
    contentDiv.style.whiteSpace = "pre-wrap";
    contentDiv.style.wordWrap = "break-word";

    this.renderControls();
  }

  private renderControls() {
    this.controlsEl.empty();

    const buttonContainer = this.controlsEl.createDiv("inboxer-buttons");
    buttonContainer.style.display = "flex";
    buttonContainer.style.gap = "8px";
    buttonContainer.style.flexWrap = "wrap";
    buttonContainer.style.marginBottom = "10px";

    const createBtn = (text: string, callback: () => void) => {
      const btn = buttonContainer.createEl("button", { text });
      btn.style.padding = "8px 12px";
      btn.style.borderRadius = "4px";
      btn.style.border = "1px solid var(--divider-color)";
      btn.style.cursor = "pointer";
      btn.style.backgroundColor = "var(--background-tertiary)";
      btn.style.color = "var(--text-normal)";
      btn.addEventListener("click", callback);
      btn.addEventListener("mouseenter", () => {
        btn.style.backgroundColor = "var(--interactive-accent)";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.backgroundColor = "var(--background-tertiary)";
      });
      return btn;
    };

    if (this.files.length > 0) {
      createBtn("Previous", () => this.previous());
      createBtn("Next", () => this.next());
      createBtn("Merge", () => this.merge());
      createBtn("Move", () => this.move());
      createBtn("Delete", () => this.delete());
    }

    createBtn("Close", () => this.close());

    // Keyboard shortcuts info
    const shortcutsEl = this.controlsEl.createDiv("inboxer-shortcuts");
    shortcutsEl.style.fontSize = "11px";
    shortcutsEl.style.color = "var(--text-muted)";
    shortcutsEl.style.marginTop = "10px";
    shortcutsEl.innerHTML = `
      <div style="line-height: 1.6;">
        <strong>Keyboard Shortcuts:</strong><br/>
        <kbd>N</kbd> Next | <kbd>P</kbd> Previous | <kbd>M</kbd> Merge | <kbd>O</kbd> Move | <kbd>D</kbd> Delete | <kbd>Esc</kbd> Close
      </div>
    `;
  }

  private async next() {
    if (this.currentIndex < this.files.length - 1) {
      this.currentIndex++;
      this.currentFile = this.files[this.currentIndex];
      await this.render();
    }
  }

  private async previous() {
    if (this.currentIndex > 0) {
      this.currentIndex--;
      this.currentFile = this.files[this.currentIndex];
      await this.render();
    }
  }

  private async merge() {
    if (!this.currentFile) return;
    await this.plugin.mergeFile(this.currentFile);
    await this.next();
  }

  private async move() {
    if (!this.currentFile) return;
    await this.plugin.moveFile(this.currentFile);
    await this.next();
  }

  private async delete() {
    if (!this.currentFile) return;
    await this.plugin.deleteFile(this.currentFile);
    await this.next();
  }

  onClose() {
    // Modal closed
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
  }
}

class FolderSuggestModal extends FuzzySuggestModal<TFolder> {
  constructor(
    app: App,
    private onChoose: (folder: TFolder) => void,
  ) {
    super(app);
    this.setPlaceholder("Move to folder\u2026");
  }

  getItems(): TFolder[] {
    const folders: TFolder[] = [];
    const collect = (f: TFolder) => {
      folders.push(f);
      for (const child of f.children) {
        if (child instanceof TFolder) collect(child);
      }
    };
    const root = this.app.vault.getRoot();
    if (root instanceof TFolder) collect(root);
    return folders;
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    this.onChoose(folder);
  }
}
