import {
  App,
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  TAbstractFile,
  TFile,
  TFolder,
  MarkdownView,
  Modal,
  Menu,
  type Tasks,
  getFrontMatterInfo,
  normalizePath,
  parseYaml,
} from "obsidian";

interface AutoCategoriesSettings {
  categoriesFolder: string;
  basesFolder: string;
  excludeFolders: string[];
  categoryCheckFolders: string[];
  showNotifications: boolean;
  caseSensitive: boolean;
  syncOnStartup: boolean;
  nestedSeparator: string;
  baseTemplate: string;
  baseTemplatePath: string;
  debounceDelay: number;
}

const DEFAULT_BASE_TEMPLATE = `filters:
  and:
    - categories.contains(link("{{categoryName}}"))
    - '!file.name.contains("Template")'
properties:
  file.name:
    displayName: Name
  created:
    displayName: Created
  file.ctime:
    displayName: File Created
  file.mtime:
    displayName: Modified
  tags:
    displayName: Tags
views:
  - type: table
    name: All
    order:
      - file.name
      - created
      - file.mtime
      - tags
    sort:
      - property: file.mtime
        direction: DESC
  - type: cards
    name: Cards
    coverProperty: cover
    order:
      - file.name
      - created
    sort:
      - property: file.mtime
        direction: DESC`;

const DEFAULT_SETTINGS: AutoCategoriesSettings = {
  categoriesFolder: "Categories",
  basesFolder: "Templates/Bases",
  excludeFolders: ["Templates"],
  categoryCheckFolders: [],
  showNotifications: true,
  caseSensitive: false,
  syncOnStartup: false,
  nestedSeparator: " - ",
  baseTemplate: DEFAULT_BASE_TEMPLATE,
  baseTemplatePath: "",
  debounceDelay: 500,
};

// Characters not allowed in category names (file names; "#", "^", "[", "]" and "|" would break wikilinks)
const INVALID_CHARS = /[\\:*?"<>|#^[\]]/g;

// Splits a frontmatter value into text and wikilinks: [[Name]], [[Name|Alias]], [[Name#Heading]]
const LINK_SPLIT = /(\[\[[^[\]|]*(?:\|.*?)?\]\])/;

// Interval for checking whether the user has finished editing the properties of the active note
const EDITING_RECHECK_MS = 250;

// An empty note younger than this was just created by Obsidian, e.g. by clicking a link without a page
const NEW_NOTE_MS = 60_000;

// Quitting Obsidian is never delayed longer than this
const QUIT_TIMEOUT_MS = 5000;

// Commands (registered in onload and listed in the settings tab)
const COMMANDS: { id: string; name: string; description: string; run: (plugin: AutoCategoriesPlugin) => unknown }[] = [
  { id: "sync-all-categories", name: "Sync all categories", description: "Process all notes in vault", run: (p) => p.syncAllCategories() },
  { id: "process-current-file", name: "Process current file categories", description: "Process only the active note", run: (p) => p.processCurrentFile() },
  { id: "show-categories-overview", name: "Show categories overview", description: "View all categories", run: (p) => p.showCategoriesOverview() },
  { id: "find-orphan-categories", name: "Find orphan categories", description: "Find unused categories", run: (p) => p.findOrphanCategories() },
];

interface ParsedCategory {
  name: string;
  alias?: string;
  // true if the entry is not written as a single wikilink and has to be rewritten
  rewrite: boolean;
  // Link target as written (e.g. "Categories/Name"), kept when the frontmatter is rewritten
  target?: string;
}

interface ProcessResult {
  // false if an error occurred (already reported to the user)
  ok: boolean;
  // The frontmatter is not valid YAML
  invalid: boolean;
  categories: string[];
  created: string[];
  rewritten: boolean;
}

/**
 * Trim and normalize a vault path entered by the user. "" stays "" and the vault root
 * ("/", "\", ".") also becomes "", so a folder setting can never point to the whole vault.
 */
function normalizeUserPath(value: string): string {
  const trimmed = value.trim();
  const path = trimmed ? normalizePath(trimmed) : "";
  return path === "/" || path === "." ? "" : path;
}

/**
 * Key for comparing folder paths: folders are matched case-insensitively. NFC plus the
 * locale-independent toLowerCase() gives the same result for every user locale.
 */
function folderKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * Unify names that look the same: composed umlauts (NFC), plain spaces instead of non-breaking and
 * other special ones, no invisible characters (soft hyphen, zero-width space). Text copied from
 * PDFs contains all of these.
 */
function cleanName(name: string): string {
  return name.normalize("NFC").replace(/[\u00AD\u200B\u2060\uFEFF]/g, "").replace(/\s/g, " ");
}

/**
 * The frontmatter key holding the categories. Like in Obsidian and Bases, upper and lower case do
 * not matter ("Categories").
 */
function findCategoriesKey(frontmatter: Record<string, unknown>): string | undefined {
  const keys = Object.keys(frontmatter);
  return keys.find((key) => key === "categories") ?? keys.find((key) => key.toLowerCase() === "categories");
}

/**
 * The categories value of a frontmatter object (undefined if missing or empty)
 */
function getCategoriesValue(frontmatter: unknown): unknown {
  if (!frontmatter || typeof frontmatter !== "object") return undefined;
  const key = findCategoriesKey(frontmatter as Record<string, unknown>);
  return (key && (frontmatter as Record<string, unknown>)[key]) || undefined;
}

/**
 * Check if a path link ("Sub/Name", "Categories/Sub/Name") points to a page path
 */
function linksToPage(linkpath: string, pagePath: string): boolean {
  return linkpath.includes("/") && ("/" + folderKey(pagePath)).endsWith("/" + folderKey(linkpath) + ".md");
}

/**
 * The name of a Markdown file without folder and extension
 */
function pageName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
}

/**
 * Normalize a list of folder paths, drop empty entries and case-insensitive duplicates
 */
function normalizeFolderList(folders: string[]): string[] {
  const result = new Map<string, string>();
  for (const folder of folders.map(normalizeUserPath)) {
    if (folder && !result.has(folderKey(folder))) result.set(folderKey(folder), folder);
  }
  return Array.from(result.values());
}

/**
 * Check if a path lies inside a folder (including subfolders, case-insensitive)
 */
function isInFolder(path: string, folder: string): boolean {
  return !!folder && folderKey(path).startsWith(folderKey(folder) + "/");
}

export default class AutoCategoriesPlugin extends Plugin {
  settings: AutoCategoriesSettings = DEFAULT_SETTINGS;
  // Notes waiting to be processed, by path
  private scheduled = new Map<string, { file: TFile; timer: ReturnType<typeof setTimeout> }>();
  // Changed note that is still the active note; its frontmatter is rewritten when the user leaves it
  private pendingActiveFile: TFile | null = null;
  // Serializes category file creation (see ensureCategoryExists)
  private categoryQueue: Promise<void> = Promise.resolve();
  // Running renames (see queueRename); processing waits for them
  private renaming: Promise<unknown> = Promise.resolve();
  // Page being renamed by the plugin itself; its rename event is ignored
  private ownRename: string | null = null;
  // Processing runs that passed the rename lock; a rename waits for them before it starts
  private processing = new Set<Promise<ProcessResult>>();

  async onload() {
    await this.loadSettings();

    this.addSettingTab(new AutoCategoriesSettingTab(this.app, this));
    this.addRibbonIcon("folder-sync", "Sync all categories", () =>
      this.syncAllCategories()
    );
    for (const command of COMMANDS) {
      this.addCommand({ id: command.id, name: command.name, callback: () => command.run(this) });
    }

    // Process file when metadata changes (frontmatter is parsed)
    this.registerEvent(
      this.app.metadataCache.on('changed', (file: TFile) => this.onFileChanged(file))
    );
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onFileRenamed(file, oldPath)));

    // The frontmatter of the note being edited is rewritten when the user leaves it (other tab, other note, closed)
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.onNoteLeft()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.onNoteLeft()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.onNoteLeft()));
    this.registerEvent(this.app.workspace.on("quit", (tasks) => this.onQuit(tasks)));

    // Auto-sync on startup if enabled (wait for vault to be fully loaded)
    if (this.settings.syncOnStartup) {
      this.app.workspace.onLayoutReady(() => {
        this.syncAllCategories();
      });
    }
  }

  onunload() {
    // Waiting notes must not stay unprocessed
    this.processWaitingNotes();
  }

  /**
   * Obsidian waits for the promises added to tasks before it closes
   */
  private onQuit(tasks: Tasks) {
    if (this.scheduled.size === 0 && !this.pendingActiveFile && this.processing.size === 0) return;
    tasks.addPromise(
      Promise.race([this.processWaitingNotes(), new Promise((resolve) => setTimeout(resolve, QUIT_TIMEOUT_MS))])
    );
  }

  /**
   * Process all waiting notes right away; resolves when they and all running ones are done
   */
  private processWaitingNotes(): Promise<unknown> {
    const files = Array.from(this.scheduled.values(), (entry) => entry.file);
    if (this.pendingActiveFile && !files.includes(this.pendingActiveFile)) files.push(this.pendingActiveFile);
    for (const file of files) this.unschedule(file);
    return Promise.all([...files.map((file) => this.processFile(file)), ...this.processing]);
  }

  private onFileChanged(file: TFile) {
    if (!this.getCachedCategories(file)) {
      this.unschedule(file);
      return;
    }
    if (this.isActiveNote(file)) this.setPendingActiveFile(file);
    this.schedule(file);
  }

  private setPendingActiveFile(file: TFile) {
    // There is only one active note, so another pending note has been left
    if (this.pendingActiveFile && this.pendingActiveFile !== file) this.schedule(this.pendingActiveFile);
    this.pendingActiveFile = file;
  }

  /**
   * Process the pending note completely once it is no longer the active note. The debounce delay
   * gives Obsidian time to save the note while its tab is closing.
   */
  private onNoteLeft() {
    const file = this.pendingActiveFile;
    if (!file || this.isActiveNote(file)) return;
    this.pendingActiveFile = null;
    this.schedule(file);
  }

  /**
   * Process a note after a delay; calling it again restarts the delay
   */
  private schedule(file: TFile, delay = this.settings.debounceDelay) {
    const path = file.path;
    clearTimeout(this.scheduled.get(path)?.timer);
    const timer = setTimeout(() => {
      this.scheduled.delete(path);
      this.processScheduled(file);
    }, delay);
    this.scheduled.set(path, { file, timer });
  }

  private unschedule(file: TFile) {
    if (this.pendingActiveFile === file) this.pendingActiveFile = null;
    clearTimeout(this.scheduled.get(file.path)?.timer);
    this.scheduled.delete(file.path);
  }

  /**
   * For the active note, only missing pages and bases are created, and only once the user is no
   * longer editing the properties (a half-typed name must not become a category). Its frontmatter
   * is rewritten when the note is left. All other notes are processed completely.
   */
  private processScheduled(file: TFile) {
    if (!this.isActiveNote(file)) {
      if (this.pendingActiveFile === file) this.pendingActiveFile = null;
      this.processFile(file);
      return;
    }
    this.setPendingActiveFile(file);
    if (this.isEditingProperties()) {
      this.schedule(file, Math.max(this.settings.debounceDelay, EDITING_RECHECK_MS));
    } else {
      this.processFile(file, false);
    }
  }

  /**
   * The note is the active file (also while a sidebar has the focus) and still open in an editor;
   * getActiveFile() may still return a note that was just closed
   */
  private isActiveNote(file: TFile): boolean {
    return this.app.workspace.getActiveFile()?.path === file.path && !!this.getOpenView(file);
  }

  private getOpenView(file: TFile): MarkdownView | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) return leaf.view;
    }
    return null;
  }

  /**
   * Check if the focus is in the properties of the active note or, in source mode, the cursor is in
   * its frontmatter. The focused element is used instead of editor.hasFocus(), because it stays the
   * same while another app is in front.
   */
  private isEditingProperties(): boolean {
    const focused = activeDocument.activeElement;
    // Also while a dialog (e.g. the command palette) covers the properties
    if (focused?.closest(".metadata-container, .modal-container")) return true;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode() !== "source" || !view.contentEl.contains(focused)) return false;
    const cursor = view.editor.getCursor();
    // Leaving the properties with the keyboard puts the cursor at the very start of the note
    return cursor.line > 0 && view.editor.posToOffset(cursor) < getFrontMatterInfo(view.editor.getValue()).contentStart;
  }

  async loadSettings() {
    const settings: AutoCategoriesSettings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    // Paths saved by older versions may not be normalized
    settings.categoriesFolder = normalizeUserPath(settings.categoriesFolder) || DEFAULT_SETTINGS.categoriesFolder;
    settings.basesFolder = normalizeUserPath(settings.basesFolder) || DEFAULT_SETTINGS.basesFolder;
    settings.excludeFolders = normalizeFolderList(settings.excludeFolders);
    settings.categoryCheckFolders = normalizeFolderList(settings.categoryCheckFolders);
    settings.baseTemplatePath = normalizeUserPath(settings.baseTemplatePath);
    this.settings = settings;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /**
   * Show a notice if notifications are enabled
   */
  private notify(message: string) {
    if (this.settings.showNotifications) {
      new Notice(message);
    }
  }

  /**
   * Check if a file should be excluded from processing
   */
  private shouldExcludeFile(file: TFile): boolean {
    return [this.settings.categoriesFolder, ...this.settings.excludeFolders].some((folder) =>
      isInFolder(file.path, folder)
    );
  }

  /**
   * The categories frontmatter value of a note from the metadata cache
   * (undefined for notes without categories and, unless includeExcluded is set, for excluded notes).
   * The cache may lag behind the file, see readCategories.
   */
  private getCachedCategories(file: TFile, includeExcluded = false): unknown {
    if (!includeExcluded && this.shouldExcludeFile(file)) return undefined;
    return getCategoriesValue(this.app.metadataCache.getFileCache(file)?.frontmatter);
  }

  /**
   * The categories frontmatter value of a note as it is right now, including text in an open editor
   * that is not saved yet. invalid is set if the frontmatter is not valid YAML.
   */
  private async readCategories(file: TFile): Promise<{ value?: unknown; invalid: boolean }> {
    const content = this.getOpenView(file)?.getViewData() || (await this.app.vault.read(file));
    try {
      return { value: getCategoriesValue(parseYaml(getFrontMatterInfo(content).frontmatter)), invalid: false };
    } catch {
      return { invalid: true };
    }
  }

  private getCategoryPath(categoryName: string): string {
    return `${this.resolveFolderPath(this.settings.categoriesFolder)}/${categoryName}.md`;
  }

  private getBasePath(categoryName: string): string {
    return `${this.resolveFolderPath(this.settings.basesFolder)}/${categoryName}.base`;
  }

  /**
   * The vault folder of a folder setting, matched case-insensitively per path segment
   * (null for a missing folder and the vault root)
   */
  private getFolder(path: string): TFolder | null {
    const exact = path ? this.app.vault.getAbstractFileByPath(path) : null;
    if (exact instanceof TFolder) return exact.isRoot() ? null : exact;
    let folder: TFolder | null = path ? this.app.vault.getRoot() : null;
    for (const segment of path.split("/")) {
      const children: TAbstractFile[] = folder ? folder.children : [];
      folder = (children.find((c) => c instanceof TFolder && folderKey(c.name) === folderKey(segment)) as TFolder) ?? null;
    }
    return folder;
  }

  /**
   * The path of the existing folder (in its actual spelling), or the setting if it does not exist yet
   */
  private resolveFolderPath(path: string): string {
    return this.getFolder(path)?.path ?? path;
  }

  /**
   * Convert nested category path to flat name with separator
   * e.g., "Travel/Europe/Germany" -> "Travel - Europe - Germany"
   */
  private flattenCategoryName(name: string): string {
    if (!name.includes("/")) {
      return name;
    }
    return name
      .split("/")
      .map(s => s.trim())
      .filter(s => s.length > 0)
      .join(this.settings.nestedSeparator);
  }

  /**
   * Parse a single entry of the categories frontmatter field.
   * An entry may contain several links ("[[A]], [[B]]"), which become separate categories.
   * Returns [] for empty entries and for unfinished links (e.g. still being typed).
   * sourcePath is the note containing the entry (used to resolve path links). formerPage is the old
   * path of a page that was just renamed: path links to it still stand for the old name.
   */
  private parseCategoryValue(value: unknown, sourcePath: string, formerPage?: string): ParsedCategory[] {
    if (value === null || value === undefined) return [];
    if (typeof value === "object" && !Array.isArray(value)) return [];

    const str = String(value).trim();
    if (!str.includes("[[")) {
      return str ? [{ name: str, rewrite: true }] : [];
    }

    // Odd indices are links, even indices the text around them
    const parts = str.split(LINK_SPLIT);
    if (parts.length === 1) return [];
    const singleLink = parts.length === 3 && !parts[0] && !parts[2];

    const result: ParsedCategory[] = [];
    parts.forEach((part, index) => {
      if (index % 2 === 0) {
        // Text next to links ("[[A]], B"): comma-separated plain categories, leftover brackets are dropped
        for (const text of part.split(",")) {
          const name = text.replace(/[[\]]/g, "").trim();
          if (name) result.push({ name, rewrite: true });
        }
        return;
      }

      // [[Category|Alias]] -> Category (alias is kept separately)
      const inner = part.slice(2, -2);
      const pipeIndex = inner.indexOf("|");
      const target = pipeIndex === -1 ? inner : inner.slice(0, pipeIndex);
      const alias = pipeIndex === -1 ? undefined : inner.slice(pipeIndex + 1) || undefined;

      // [[Category#Heading]] -> Category
      const hashIndex = target.indexOf("#");
      const linkpath = hashIndex === -1 ? target : target.slice(0, hashIndex);
      // Path links ([[Categories/Sub/Category]]) are resolved to the existing category file
      const file = linkpath.includes("/") ? this.resolveCategoryLink(linkpath, sourcePath) : null;
      const name =
        formerPage && linksToPage(linkpath, formerPage)
          ? pageName(formerPage)
          : file
            ? file.basename
            : this.stripFolderPrefix(linkpath);
      if (name.trim()) {
        const rewrite = !singleLink || hashIndex !== -1;
        result.push({ name, alias, rewrite, target: rewrite ? undefined : target });
      }
    });
    return result;
  }

  /**
   * The category file a path link points to (only files in the categories folder or a check folder)
   */
  private resolveCategoryLink(linkpath: string, sourcePath: string): TFile | null {
    const file = this.app.metadataCache.getFirstLinkpathDest(linkpath.trim(), sourcePath);
    return file && file.extension === "md" && this.isInCategoryFolders(file.path) ? file : null;
  }

  /**
   * Check if a path lies in a folder that may contain category pages (categories folder or a check folder)
   */
  private isInCategoryFolders(path: string): boolean {
    return [this.settings.categoriesFolder, ...this.settings.categoryCheckFolders].some((folder) => isInFolder(path, folder));
  }

  /**
   * Fallback for path links that cannot be resolved (e.g. the category file does not exist yet):
   * [[Categories/Category]] -> Category (longest matching folder, case-insensitive)
   */
  private stripFolderPrefix(name: string): string {
    // Compared per path segment, so the lower case of a character may have a different length
    const segments = name.split("/");
    let strip = 0;
    for (const folder of [this.settings.categoriesFolder, ...this.settings.categoryCheckFolders]) {
      const folderSegments = folder ? folder.split("/") : [];
      if (
        folderSegments.length > strip &&
        folderSegments.length < segments.length &&
        folderSegments.every((segment, i) => folderKey(segment) === folderKey(segments[i]))
      ) {
        strip = folderSegments.length;
      }
    }
    return segments.slice(strip).join("/");
  }

  /**
   * Resolve the categories frontmatter value: final (flattened, sanitized, deduplicated) category names,
   * the wikilinks to write back and whether the frontmatter has to be rewritten.
   * Entries that are already written correctly (e.g. [[Categories/Name]]) are written back as they are.
   * A single value is rewritten as a list, because the base filter (categories.contains) needs one.
   */
  private normalizeCategories(value: unknown, sourcePath: string, formerPage?: string): {
    names: string[];
    links: string[];
    needsUpdate: boolean;
    warnings: string[];
  } {
    type Category = { name: string; alias?: string; target?: string };
    // Keyed by normalized name, so aliases of case-insensitive duplicates are kept
    const categories = new Map<string, Category>();
    // Order of the entries to write back; unfinished links (e.g. still being typed) are kept as written
    const output: (string | Category)[] = [];
    const warnings: string[] = [];
    let needsUpdate = false;

    for (const entry of Array.isArray(value) ? value : [value]) {
      const parsedEntries = this.parseCategoryValue(entry, sourcePath, formerPage);
      if (parsedEntries.length === 0 && typeof entry === "string" && entry.includes("[[")) {
        output.push(entry);
        continue;
      }

      for (const parsed of parsedEntries) {
        // Validate and potentially flatten category name
        const validation = this.validateCategoryName(parsed.name);
        if (validation.error) {
          warnings.push(validation.error);
        }

        const name = validation.sanitized;
        if (parsed.rewrite || name !== parsed.name) {
          needsUpdate = true;
        }
        if (!name) continue;

        const key = this.normalizeCategoryName(name);
        const existing = categories.get(key);
        if (existing) {
          needsUpdate = true;
          existing.alias = existing.alias || parsed.alias;
        } else {
          const category = { name, alias: parsed.alias, target: name === parsed.name ? parsed.target : undefined };
          categories.set(key, category);
          output.push(category);
        }
      }
    }

    return {
      names: Array.from(categories.values(), (c) => c.name),
      links: output.map((c) => (typeof c === "string" ? c : this.formatCategoryLink(c.target ?? c.name, c.alias))),
      needsUpdate: needsUpdate || (!Array.isArray(value) && categories.size > 0),
      warnings,
    };
  }

  /**
   * Build the wikilink stored in the frontmatter
   */
  private formatCategoryLink(categoryName: string, alias?: string): string {
    return alias ? `[[${categoryName}|${alias}]]` : `[[${categoryName}]]`;
  }

  /**
   * Validate and sanitize a category name
   */
  private validateCategoryName(name: string): {
    valid: boolean;
    sanitized: string;
    error?: string;
  } {
    // First flatten nested paths
    const trimmed = this.flattenCategoryName(cleanName(name)).trim();
    if (!trimmed) {
      return { valid: false, sanitized: "", error: "Category name is empty" };
    }

    const sanitized = trimmed.replace(INVALID_CHARS, "-");
    if (sanitized !== trimmed) {
      return {
        valid: false,
        sanitized,
        error: `Invalid characters in "${trimmed}", sanitized to "${sanitized}"`,
      };
    }

    return { valid: true, sanitized };
  }

  /**
   * Process the active note right away (command) and report what was done
   */
  async processCurrentFile() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active file");
      return;
    }
    if (file.extension !== "md") {
      new Notice(`"${file.name}" is not a note`);
      return;
    }
    if (this.shouldExcludeFile(file)) {
      new Notice(`"${file.basename}" is in the categories folder or an excluded folder and is not processed`);
      return;
    }

    this.unschedule(file);
    const { ok, invalid, categories, created, rewritten } = await this.processNote(file, true);
    if (!ok) return;
    if (invalid) {
      new Notice(`The properties of "${file.basename}" are not valid YAML. Nothing was changed.`);
    } else if (categories.length === 0) {
      new Notice(`No categories in "${file.basename}"`);
    } else {
      new Notice(
        `Categories: ${categories.length}, created: ${created.length}, properties ${rewritten ? "updated" : "unchanged"}`
      );
    }
  }

  /**
   * Process a single file. Returns false if an error occurred.
   * Without rewrite, only missing pages and bases are created and the note itself is not changed.
   */
  async processFile(file: TFile, rewrite = true): Promise<boolean> {
    return (await this.processNote(file, rewrite)).ok;
  }

  /**
   * Waits for a running rename, so a note that still links the old name does not recreate it.
   */
  private async processNote(file: TFile, rewrite: boolean): Promise<ProcessResult> {
    await this.renaming;
    const task = this.processNoteNow(file, rewrite);
    this.processing.add(task);
    try {
      return await task;
    } finally {
      this.processing.delete(task);
    }
  }

  private async processNoteNow(file: TFile, rewrite: boolean): Promise<ProcessResult> {
    const nothing: ProcessResult = { ok: true, invalid: false, categories: [], created: [], rewritten: false };
    try {
      // The note may have been deleted meanwhile (debounce, note left after deleting it)
      if (!this.app.vault.getAbstractFileByPath(file.path) || this.shouldExcludeFile(file)) return nothing;

      // The metadata cache may lag behind, and an outdated name would create a category
      const { value, invalid } = await this.readCategories(file);
      if (!value) return { ...nothing, invalid };

      let result = this.normalizeCategories(value, file.path);
      let rewritten = false;

      // Update frontmatter if needed (atomic, YAML is written by Obsidian). The result is recomputed
      // from the frontmatter being written, so an edit made in the meantime is not lost.
      if (rewrite && result.needsUpdate) {
        await this.getOpenView(file)?.save();
        await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
          const key = findCategoriesKey(frontmatter);
          result = this.normalizeCategories(key && frontmatter[key], file.path);
          if (key && result.needsUpdate) {
            frontmatter[key] = result.links;
            rewritten = true;
          }
        });
      }

      if (rewrite) {
        for (const warning of result.warnings) {
          new Notice(warning);
        }
      }

      // Create category and base files (a failing category does not stop the others)
      const created: string[] = [];
      let ok = true;
      for (const categoryName of result.names) {
        const outcome = await this.ensureCategoryExists(categoryName);
        if (outcome === "created") created.push(categoryName);
        if (outcome === "failed") ok = false;
      }
      return { ok, invalid: false, categories: result.names, created, rewritten };
    } catch (error) {
      console.error("Auto Categories: Error processing file", error);
      new Notice(`Error processing ${file.name}: ${error}`);
      return { ...nothing, ok: false };
    }
  }

  /**
   * Ensure a category file and its base file exist ("created" refers to the category page).
   * Calls are serialized so that concurrent processing (debounced events, sync)
   * never tries to create the same file twice.
   */
  ensureCategoryExists(categoryName: string): Promise<"created" | "existing" | "failed"> {
    const task = this.categoryQueue.then(() => this.createMissingCategoryFiles(categoryName));
    this.categoryQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async createMissingCategoryFiles(categoryName: string): Promise<"created" | "existing" | "failed"> {
    try {
      await this.ensureFolderExists(this.settings.categoriesFolder);
      await this.ensureFolderExists(this.settings.basesFolder);

      // An existing category file may live in a subfolder, a check folder or differ in case
      const existingPage = this.findCategoryFile(categoryName);
      const name = existingPage ? existingPage.basename : categoryName;

      // The base comes first, so the embed of a new page finds it
      if (!(await this.findBaseFile(name, existingPage))) {
        await this.app.vault.create(this.getBasePath(name), await this.generateBaseContent(name));
      }

      const categoryContent = `---
tags:
  - categories
---

![[${name}.base]]
`;
      // Clicking a link before its page exists makes Obsidian create an empty note: use it as the page
      const emptyNote = existingPage ?? this.findNewEmptyNote(categoryName);
      if (!emptyNote) {
        await this.app.vault.create(this.getCategoryPath(categoryName), categoryContent);
      } else if (this.isNewEmptyNote(emptyNote)) {
        // The user may already be typing in it: that text is saved first and kept
        await this.getOpenView(emptyNote)?.save();
        if (!existingPage) await this.app.vault.rename(emptyNote, this.getCategoryPath(categoryName));
        if (isInFolder(emptyNote.path, this.settings.categoriesFolder)) {
          await this.app.vault.process(emptyNote, (content) => (content.trim() ? content : categoryContent));
        }
      }
      if (existingPage) return "existing";
      this.notify(`Created category: ${categoryName}`);
      return "created";
    } catch (error) {
      console.error(
        `Auto Categories: Error creating category "${categoryName}"`,
        error
      );
      new Notice(`Error creating category "${categoryName}": ${error}`);
      return "failed";
    }
  }

  private isNewEmptyNote(file: TFile): boolean {
    return file.stat.size === 0 && Date.now() - file.stat.ctime < NEW_NOTE_MS;
  }

  /**
   * An empty note with the name of a category that was created just now outside the categories folder
   */
  private findNewEmptyNote(categoryName: string): TFile | null {
    return (
      this.app.vault.getMarkdownFiles().find((file) =>
        this.categoryNamesMatch(file.basename, categoryName) && this.isNewEmptyNote(file) && !this.shouldExcludeFile(file)
      ) ?? null
    );
  }

  /**
   * Ensure a folder exists
   */
  async ensureFolderExists(folderPath: string) {
    let currentPath = "";

    for (const part of folderPath.split("/")) {
      // An existing folder that differs only in case is reused
      currentPath = this.resolveFolderPath(currentPath ? `${currentPath}/${part}` : part);
      if (!this.app.vault.getAbstractFileByPath(currentPath)) {
        try {
          await this.app.vault.createFolder(currentPath);
        } catch (error) {
          if (!this.app.vault.getAbstractFileByPath(currentPath)) {
            throw error;
          }
        }
      }
    }
  }

  /**
   * Generate base content using the template (from file or inline)
   */
  async generateBaseContent(categoryName: string): Promise<string> {
    let template = this.settings.baseTemplate;

    // Try to load template from file if path is specified
    if (this.settings.baseTemplatePath) {
      const templateFile = this.app.vault.getAbstractFileByPath(this.settings.baseTemplatePath);
      if (templateFile instanceof TFile) {
        try {
          template = await this.app.vault.read(templateFile);
        } catch (error) {
          console.warn(`Auto Categories: Could not read template file "${this.settings.baseTemplatePath}", using inline template`);
        }
      } else {
        console.warn(`Auto Categories: Template file "${this.settings.baseTemplatePath}" not found, using inline template`);
      }
    }

    // Use a replacer function so "$" in category names is not interpreted as a replacement pattern
    return template.replace(/\{\{categoryName\}\}/g, () => categoryName) + "\n";
  }

  /**
   * Get all categories used in the vault, optionally including notes in excluded folders and category pages
   */
  getAllUsedCategories(includeExcluded = false): Set<string> {
    const allCategories = new Set<string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      for (const categoryName of this.normalizeCategories(this.getCachedCategories(file, includeExcluded), file.path).names) {
        allCategories.add(categoryName);
      }
    }
    return allCategories;
  }

  /**
   * Get all category files from categoriesFolder (including subfolders) and optionally
   * from categoryCheckFolders. Check folders are only used to detect existing categories,
   * never for orphans or deletion.
   */
  private getCategoryFiles(includeCheckFolders: boolean): TFile[] {
    const files: TFile[] = [];
    const seenPaths = new Set<string>();

    const processFolder = (folder: TFolder) => {
      for (const child of folder.children) {
        if (child instanceof TFile && child.extension === "md") {
          if (!seenPaths.has(child.path)) {
            seenPaths.add(child.path);
            files.push(child);
          }
        } else if (child instanceof TFolder) {
          processFolder(child);
        }
      }
    };

    // Main categories folder first, then additional category check folders
    const { categoriesFolder, categoryCheckFolders } = this.settings;
    for (const folderPath of includeCheckFolders ? [categoriesFolder, ...categoryCheckFolders] : [categoriesFolder]) {
      // Matched case-insensitively; never the vault root (getFolder returns null for it)
      const folder = this.getFolder(folderPath);
      if (folder) {
        processFolder(folder);
      }
    }

    return files;
  }

  /**
   * Get all existing category names (categoriesFolder only, unless includeCheckFolders is set)
   */
  getAllExistingCategories(includeCheckFolders = false): string[] {
    const categories = new Map<string, string>();
    for (const file of this.getCategoryFiles(includeCheckFolders)) {
      const key = this.normalizeCategoryName(file.basename);
      if (!categories.has(key)) {
        categories.set(key, file.basename);
      }
    }
    return Array.from(categories.values());
  }

  /**
   * Find the file of a category (respecting caseSensitive setting).
   * Looks in categoriesFolder and (unless includeCheckFolders is false) categoryCheckFolders,
   * including subfolders.
   */
  private findCategoryFile(categoryName: string, includeCheckFolders = true): TFile | null {
    const direct = this.app.vault.getAbstractFileByPath(this.getCategoryPath(categoryName));
    if (direct instanceof TFile) {
      return direct;
    }

    return (
      this.getCategoryFiles(includeCheckFolders).find((file) =>
        this.categoryNamesMatch(file.basename, categoryName)
      ) ?? null
    );
  }

  /**
   * Find the base file of a category: in the bases folder or, if the user moved it, the file that
   * the category page embeds (![[Name.base]])
   */
  private async findBaseFile(categoryName: string, page: TFile | null): Promise<TFile | null> {
    const standard = this.app.vault.getAbstractFileByPath(this.getBasePath(categoryName));
    if (standard instanceof TFile) return standard;
    const moved = page && this.app.metadataCache.getFirstLinkpathDest(`${categoryName}.base`, page.path);
    if (!moved || !this.categoryNamesMatch(moved.basename, categoryName)) return null;
    return this.embedPattern(categoryName).test(await this.app.vault.read(page)) ? moved : null;
  }

  /**
   * Matches the embed of a category's base, also with a folder or a view (![[Bases/Name.base#Cards]])
   */
  private embedPattern(categoryName: string): RegExp {
    return new RegExp(
      `(!\\[\\[(?:[^\\]|#]*/)?)${this.escapeRegex(categoryName)}(\\.base(?=[\\]|#]))`,
      this.settings.caseSensitive ? "g" : "gi"
    );
  }

  /**
   * Category pages in the categories folder that are not used in any note. Notes in excluded folders
   * count as well, so a category that is still used there is not offered for deletion.
   */
  private getOrphanCategories(existingCategories = this.getAllExistingCategories()): string[] {
    const used = new Set(Array.from(this.getAllUsedCategories(true), (cat) => this.normalizeCategoryName(cat)));
    return existingCategories.filter((cat) => !used.has(this.normalizeCategoryName(cat)));
  }

  /**
   * Show categories overview modal
   */
  showCategoriesOverview() {
    const usedCategories = this.getAllUsedCategories();
    const existingCategories = this.getAllExistingCategories().sort();
    // Categories with a file in a check folder are not missing
    const known = new Set(this.getAllExistingCategories(true).map((cat) => this.normalizeCategoryName(cat)));

    new CategoriesOverviewModal(this.app, this, {
      used: Array.from(usedCategories).sort(),
      missing: new Set(Array.from(usedCategories).filter((cat) => !known.has(this.normalizeCategoryName(cat)))),
      fileCount: existingCategories.length,
      orphans: this.getOrphanCategories(existingCategories),
    }).open();
  }

  /**
   * Key for comparing category names (respecting the caseSensitive setting)
   */
  private normalizeCategoryName(name: string): string {
    const clean = cleanName(name);
    return this.settings.caseSensitive ? clean : clean.toLowerCase();
  }

  /**
   * Check if two category names match (respecting caseSensitive setting)
   */
  private categoryNamesMatch(a: string, b: string): boolean {
    return this.normalizeCategoryName(a) === this.normalizeCategoryName(b);
  }

  /**
   * Find and show orphan categories
   */
  findOrphanCategories() {
    const orphans = this.getOrphanCategories();
    if (orphans.length === 0) {
      new Notice("No orphan categories found!");
      return;
    }

    new OrphanCategoriesModal(this.app, this, orphans).open();
  }

  /**
   * Delete a category and its base file (moved to trash according to the user's settings).
   * Returns false if nothing was deleted.
   */
  async deleteCategory(categoryName: string): Promise<boolean> {
    try {
      // Only category pages inside the categories folder are deleted, never notes in check folders
      const found = this.findCategoryFile(categoryName, false);
      const categoryFile = found && isInFolder(found.path, this.settings.categoriesFolder) ? found : null;
      // A category whose page lives in a check folder is still in use: keep its base file as well
      const checkFolderPage = categoryFile ? null : this.findCategoryFile(categoryName);
      if (checkFolderPage) {
        new Notice(`"${checkFolderPage.path}" is outside the categories folder. The category is not deleted.`);
        return false;
      }
      const baseFile = this.app.vault.getAbstractFileByPath(
        this.getBasePath(categoryFile ? categoryFile.basename : categoryName)
      );

      if (!categoryFile && !baseFile) {
        new Notice(`Category "${categoryName}" not found`);
        return false;
      }
      // Files outside the plugin's folders are never deleted, so a base the user moved is only reported
      const movedBase = baseFile ? null : await this.findBaseFile(categoryName, categoryFile);

      if (categoryFile) {
        await this.app.fileManager.trashFile(categoryFile);
      }

      if (baseFile) {
        await this.app.fileManager.trashFile(baseFile);
      }

      this.notify(`Deleted category: ${categoryName}`);
      if (movedBase) new Notice(`Base file kept: ${movedBase.path}`);
      return true;
    } catch (error) {
      new Notice(`Error deleting category: ${error}`);
      return false;
    }
  }

  /**
   * Rename a category page, its base file and the category in all notes
   */
  renameCategory(oldName: string, newName: string): Promise<boolean> {
    return this.queueRename(() => this.renameCategoryNow(oldName, newName));
  }

  /**
   * Renames run one after another; processing that already started finishes first, processing that
   * starts meanwhile waits until the rename is done.
   */
  private queueRename<T>(rename: () => Promise<T>): Promise<T> {
    const task = this.renaming.then(async () => {
      await Promise.all(this.processing);
      return rename();
    });
    this.renaming = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * A category page was renamed in Obsidian (e.g. in the file explorer): update everything that
   * depends on its name. Moving a page without changing its name needs no update.
   */
  private onFileRenamed(file: TAbstractFile, oldPath: string) {
    if (oldPath === this.ownRename || !(file instanceof TFile) || file.extension !== "md") return;
    if (!this.isInCategoryFolders(oldPath) || !this.isInCategoryFolders(file.path)) return;
    const newName = file.basename;
    if (newName !== pageName(oldPath)) {
      this.queueRename(() => this.followPageRename(file, oldPath, newName));
    }
  }

  private async followPageRename(page: TFile, oldPath: string, newName: string): Promise<void> {
    const oldName = pageName(oldPath);
    try {
      // After this event Obsidian updates the links to the page, at text positions collected before the
      // rename. Changing a note in between would damage it. Obsidian queues link updates, so a rename
      // without effect returns when that update is done.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await this.app.fileManager.renameFile(page, page.path);

      // Another page still has the old name
      const other = this.findCategoryFile(oldName);
      if (other && other !== page) return;

      const base = await this.findBaseFile(oldName, page);
      const notes = this.app.vault.getMarkdownFiles().filter((file) => this.usesCategory(file, oldName, oldPath));
      if (!base && notes.length === 0) return;

      if (this.validateCategoryName(newName).sanitized !== newName) {
        new Notice(`"${newName}" cannot be used as a category name. Notes and base file still use "${oldName}".`);
        return;
      }
      const takenBase = base && this.getOtherBaseFile(base, newName);
      if (takenBase) {
        new Notice(`Base file "${takenBase.path}" already exists. "${base.path}" is not renamed.`);
      }
      await this.updateRenamedCategory({ page, base: takenBase ? null : base, oldName, newName, oldPath });
      this.notify(`Renamed category: ${oldName} → ${newName}`);
    } catch (error) {
      console.error("Auto Categories: Error updating renamed category", error);
      new Notice(`Error renaming category: ${error}`);
    }
  }

  /**
   * Check if a note (according to the metadata cache) uses a category (formerPage: see parseCategoryValue)
   */
  private usesCategory(file: TFile, categoryName: string, formerPage?: string): boolean {
    return this.normalizeCategories(this.getCachedCategories(file), file.path, formerPage).names.some((name) =>
      this.categoryNamesMatch(name, categoryName)
    );
  }

  /**
   * The path of a base file after renaming it in its folder
   */
  private getRenamedBasePath(base: TFile, newName: string): string {
    return normalizePath(`${base.parent ? base.parent.path : ""}/${newName}.base`);
  }

  /**
   * A different file that already has the path the base file would get by the rename
   */
  private getOtherBaseFile(base: TFile, newName: string): TAbstractFile | null {
    const existing = this.app.vault.getAbstractFileByPath(this.getRenamedBasePath(base, newName));
    return existing === base ? null : existing;
  }

  /**
   * Resolves once the metadata cache has re-indexed every note that still showed the old name
   * after a rename (or after a timeout, e.g. if such a note was not changed)
   */
  private waitForReindex(oldName: string, newName: string, formerPage?: string, timeoutMs = 2000): Promise<void> {
    return new Promise((resolve) => {
      const stale = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        this.app.metadataCache.offref(ref);
        clearTimeout(timer);
        resolve();
      };
      // Registered before the scan, so no re-index after the scan is missed
      const ref = this.app.metadataCache.on("changed", (file: TFile) => {
        if (stale.delete(file.path) && stale.size === 0) done();
      });
      for (const file of this.app.vault.getMarkdownFiles()) {
        const names = this.normalizeCategories(this.getCachedCategories(file), file.path, formerPage).names;
        // A case-only rename ("foo" -> "Foo") still matches the old name in case-insensitive mode
        if (names.some((name) => name !== newName && this.categoryNamesMatch(name, oldName))) {
          stale.add(file.path);
        }
      }
      if (stale.size === 0) {
        done();
      } else {
        timer = setTimeout(done, timeoutMs);
      }
    });
  }

  private async renameCategoryNow(oldName: string, newName: string): Promise<boolean> {
    // Validate new name
    const validation = this.validateCategoryName(newName);
    if (!validation.valid || !validation.sanitized) {
      new Notice(`Invalid category name: ${validation.error || "Name is empty"}`);
      return false;
    }
    newName = validation.sanitized;

    // Check if old and new name are the same
    if (oldName === newName) {
      new Notice("New name is the same as the old name");
      return false;
    }

    // Existing category file (may be in a subfolder/check folder or differ in case from oldName)
    const categoryFile = this.findCategoryFile(oldName);
    const oldFileName = categoryFile ? categoryFile.basename : oldName;

    // Notes in check folders are never renamed by the plugin
    if (categoryFile && !isInFolder(categoryFile.path, this.settings.categoriesFolder)) {
      new Notice(`"${categoryFile.path}" is outside the categories folder. Rename it manually.`);
      return false;
    }

    // Check if new category already exists
    const existingCategory = this.findCategoryFile(newName);
    if (existingCategory && existingCategory !== categoryFile) {
      new Notice(`Category "${newName}" already exists`);
      return false;
    }

    const base = await this.findBaseFile(oldFileName, categoryFile);
    const takenBase = base && this.getOtherBaseFile(base, newName);
    if (takenBase) {
      new Notice(`Base file "${takenBase.path}" already exists`);
      return false;
    }

    try {
      // Rename category file (in its folder; links are updated according to the user's settings)
      const oldPath = categoryFile?.path;
      if (categoryFile) {
        const parentPath = categoryFile.parent ? categoryFile.parent.path : this.settings.categoriesFolder;
        this.ownRename = categoryFile.path;
        try {
          await this.app.fileManager.renameFile(
            categoryFile,
            normalizePath(`${parentPath}/${newName}.md`)
          );
        } finally {
          this.ownRename = null;
        }
      }

      await this.updateRenamedCategory({ page: categoryFile, base, oldName: oldFileName, newName, oldPath });

      this.notify(`Renamed category: ${oldName} → ${newName}`);
      return true;
    } catch (error) {
      console.error("Auto Categories: Error renaming category", error);
      new Notice(`Error renaming category: ${error}`);
      return false;
    }
  }

  /**
   * Update everything that depends on the name of a category after its page was renamed
   */
  private async updateRenamedCategory({ page, base, oldName, newName, oldPath }: {
    page: TFile | null;
    base: TFile | null;
    oldName: string;
    newName: string;
    // Path of the page before the rename
    oldPath?: string;
  }): Promise<void> {
    // 1. Rename base file
    if (base) {
      await this.app.fileManager.renameFile(base, this.getRenamedBasePath(base, newName));
    }

    // 2. Update content of category file (embedded base)
    if (page) {
      await this.app.vault.process(page, (content) =>
        content.replace(this.embedPattern(oldName), (_match, before: string, after: string) => before + newName + after)
      );
    }

    // 3. Update content of base file (link filter)
    if (base) {
      const filter = new RegExp(`link\\("${this.escapeRegex(oldName)}"\\)`, this.settings.caseSensitive ? "g" : "gi");
      await this.app.vault.process(base, (content) => content.replace(filter, () => `link("${newName}")`));
    }

    // 4. Update all notes that use this category
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!this.usesCategory(file, oldName, oldPath)) continue;

      // Replace the category in the frontmatter (plain text and wikilinks, keeps aliases)
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        const key = findCategoriesKey(fm);
        const value = key && fm[key];
        if (!key || !value) return;

        const list: unknown[] = Array.isArray(value) ? value : [value];
        let changed = false;
        const updated: unknown[] = [];
        for (const cat of list) {
          const parsed = this.parseCategoryValue(cat, file.path, oldPath);
          const sanitized = parsed.map((p) => this.validateCategoryName(p.name).sanitized);
          if (!sanitized.some((name) => this.categoryNamesMatch(name, oldName))) {
            updated.push(cat);
            continue;
          }
          // An entry with several links ("[[Old]], [[B]]") is split into separate links
          changed = true;
          parsed.forEach((p, i) => {
            if (sanitized[i]) {
              const name = this.categoryNamesMatch(sanitized[i], oldName) ? newName : sanitized[i];
              updated.push(this.formatCategoryLink(name, p.alias));
            }
          });
        }

        if (changed) fm[key] = updated;
      });
    }

    // 5. Wait until the metadata cache shows the new name (the overview reads it)
    await this.waitForReindex(oldName, newName, oldPath);

    // 6. Refresh the active editor if it was affected (re-render by setting the same state)
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file && this.getCachedCategories(activeView.file, true)) {
      await activeView.setState(activeView.getState(), { history: false });
    }
  }

  /**
   * Escape special regex characters in a string
   */
  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * Sync all categories across the vault
   */
  async syncAllCategories() {
    // Count the categories after a running rename
    await this.renaming;
    let processedCount = 0;
    let errorCount = 0;
    const allCategories = new Set<string>();

    for (const file of this.app.vault.getMarkdownFiles()) {
      const cachedCategories = this.getCachedCategories(file);
      if (!cachedCategories) continue;

      for (const categoryName of this.normalizeCategories(cachedCategories, file.path).names) {
        allCategories.add(this.normalizeCategoryName(categoryName));
      }

      // processFile handles its own errors and reports them via its return value
      if (await this.processFile(file)) {
        processedCount++;
      } else {
        errorCount++;
      }
    }

    let message = `Synced ${allCategories.size} categories from ${processedCount} files`;
    if (errorCount > 0) {
      message += ` (${errorCount} errors)`;
    }
    new Notice(message);
  }
}

/**
 * Rename Category Modal
 */
class RenameCategoryModal extends Modal {
  categoryName: string;
  onRename: (newName: string) => void;

  constructor(app: App, categoryName: string, onRename: (newName: string) => void) {
    super(app);
    this.categoryName = categoryName;
    this.onRename = onRename;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Rename category");

    contentEl.createEl("p", { text: `Current name: ${this.categoryName}` });

    const inputContainer = contentEl.createDiv({ cls: "auto-categories-rename-input" });
    const input = inputContainer.createEl("input", {
      type: "text",
      value: this.categoryName,
    });
    input.focus();
    input.select();

    const buttonContainer = contentEl.createDiv({ cls: "auto-categories-rename-buttons" });

    const cancelBtn = buttonContainer.createEl("button", { text: "Cancel" });
    cancelBtn.onclick = () => this.close();

    const renameBtn = buttonContainer.createEl("button", { text: "Rename", cls: "mod-cta" });
    renameBtn.onclick = () => {
      const newName = input.value.trim();
      if (!newName) {
        new Notice("Category name cannot be empty");
        return;
      }
      this.close();
      this.onRename(newName);
    };

    // Enter submits, Escape cancels
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        renameBtn.click();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Categories Overview Modal
 */
interface CategoriesOverview {
  used: string[];
  // Used categories without a category file
  missing: Set<string>;
  fileCount: number;
  orphans: string[];
}

class CategoriesOverviewModal extends Modal {
  plugin: AutoCategoriesPlugin;
  overview: CategoriesOverview;

  constructor(app: App, plugin: AutoCategoriesPlugin, overview: CategoriesOverview) {
    super(app);
    this.plugin = plugin;
    this.overview = overview;
  }

  /**
   * Add a list item with a right-click context menu to rename the category
   */
  private addCategoryItem(list: HTMLElement, categoryName: string, text?: string): HTMLElement {
    const li = list.createEl("li", { text, cls: "auto-categories-item" });
    li.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      new Menu()
        .addItem((item) => {
          item.setTitle("Rename")
            .setIcon("pencil")
            .onClick(() => {
              new RenameCategoryModal(this.app, categoryName, async (newName) => {
                if (await this.plugin.renameCategory(categoryName, newName)) {
                  // Refresh the modal
                  this.close();
                  this.plugin.showCategoriesOverview();
                }
              }).open();
            });
        })
        .showAtMouseEvent(event);
    });
    return li;
  }

  onOpen() {
    const { contentEl } = this;
    const { used, missing, fileCount, orphans } = this.overview;
    contentEl.empty();
    this.setTitle("Categories overview");

    // Stats
    const statsEl = contentEl.createDiv({ cls: "auto-categories-stats" });
    statsEl.createEl("p", { text: `Used in notes: ${used.length}` });
    statsEl.createEl("p", { text: `Category files: ${fileCount}` });

    // Used categories
    contentEl.createEl("h3", { text: "Used categories" });
    const usedList = contentEl.createEl("ul");
    for (const cat of used) {
      const li = this.addCategoryItem(usedList, cat);
      li.createEl("span", { text: cat });
      if (missing.has(cat)) {
        li.createEl("span", {
          text: " (missing file)",
          cls: "auto-categories-warning",
        });
      }
    }

    // Orphans
    if (orphans.length > 0) {
      contentEl.createEl("h3", { text: "Orphan categories (unused)" });
      const orphanList = contentEl.createEl("ul", { cls: "auto-categories-orphan-list" });
      for (const cat of orphans) {
        this.addCategoryItem(orphanList, cat, cat);
      }
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Orphan Categories Modal
 */
class OrphanCategoriesModal extends Modal {
  plugin: AutoCategoriesPlugin;
  orphans: string[];

  constructor(app: App, plugin: AutoCategoriesPlugin, orphans: string[]) {
    super(app);
    this.plugin = plugin;
    this.orphans = orphans;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Orphan categories");

    contentEl.createEl("p", {
      text: `Found ${this.orphans.length} categories that are not used in any note:`,
    });

    const list = contentEl.createEl("ul", { cls: "auto-categories-orphan-list" });
    for (const cat of this.orphans) {
      const li = list.createEl("li", { cls: "auto-categories-orphan-item" });
      li.createEl("span", { text: cat });

      const deleteBtn = li.createEl("button", { text: "Delete" });
      deleteBtn.onclick = async () => {
        // Prevent double clicks while deleting
        deleteBtn.disabled = true;
        if (!(await this.plugin.deleteCategory(cat))) {
          deleteBtn.disabled = false;
          return;
        }
        li.remove();
        this.orphans = this.orphans.filter((c) => c !== cat);
        if (this.orphans.length === 0) {
          this.close();
        }
      };
    }

    // Delete all button
    if (this.orphans.length > 1) {
      const deleteAllBtn = contentEl.createEl("button", {
        text: "Delete all orphans",
        cls: "auto-categories-delete-all",
      });
      deleteAllBtn.onclick = async () => {
        deleteAllBtn.disabled = true;
        for (const cat of [...this.orphans]) {
          await this.plugin.deleteCategory(cat);
        }
        this.close();
      };
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Settings Tab
 */
class AutoCategoriesSettingTab extends PluginSettingTab {
  plugin: AutoCategoriesPlugin;

  constructor(app: App, plugin: AutoCategoriesPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /**
   * Text setting that stores the converted value and saves the settings on change
   */
  private addTextSetting(name: string, desc: string, placeholder: string, value: string, store: (value: string) => void) {
    new Setting(this.containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((text) =>
        text
          .setPlaceholder(placeholder)
          .setValue(value)
          .onChange(async (newValue) => {
            store(newValue);
            await this.plugin.saveSettings();
          })
      );
  }

  private addToggleSetting(name: string, desc: string, key: "syncOnStartup" | "caseSensitive" | "showNotifications") {
    new Setting(this.containerEl)
      .setName(name)
      .setDesc(desc)
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings[key])
          .onChange(async (value) => {
            this.plugin.settings[key] = value;
            await this.plugin.saveSettings();
          })
      );
  }

  display(): void {
    const { containerEl } = this;
    const settings = this.plugin.settings;
    containerEl.empty();
    const folderList = (value: string) => normalizeFolderList(value.split(","));

    // Folders Section
    new Setting(containerEl).setName("Folders").setHeading();

    this.addTextSetting("Categories folder", "Folder where category pages are created", "Categories",
      settings.categoriesFolder, (value) => (settings.categoriesFolder = normalizeUserPath(value) || "Categories"));
    this.addTextSetting("Bases folder", "Folder where base files are created", "Templates/Bases",
      settings.basesFolder, (value) => (settings.basesFolder = normalizeUserPath(value) || "Templates/Bases"));
    this.addTextSetting("Exclude folders", "Folders to exclude from processing (comma-separated)", "Templates, Archive",
      settings.excludeFolders.join(", "), (value) => (settings.excludeFolders = folderList(value)));
    this.addTextSetting("Additional category check folders",
      "Additional folders to check for existing categories (comma-separated). Used to determine if a category already exists.",
      "Notes/Categories, Projects",
      settings.categoryCheckFolders.join(", "), (value) => (settings.categoryCheckFolders = folderList(value)));

    // Behavior Section
    new Setting(containerEl).setName("Behavior").setHeading();

    this.addToggleSetting("Sync on startup", "Automatically sync all categories when Obsidian starts", "syncOnStartup");
    this.addToggleSetting("Case sensitive", "Treat 'Urlaub' and 'urlaub' as different categories", "caseSensitive");
    this.addToggleSetting("Show notifications", "Show notices when categories are created", "showNotifications");
    this.addTextSetting("Nested category separator", "Separator for nested categories (e.g., Travel/Europe becomes Travel - Europe)", " - ",
      settings.nestedSeparator, (value) => (settings.nestedSeparator = value || " - "));
    this.addTextSetting("Debounce delay (ms)", "Delay before a changed note is processed. For the note you are editing it starts once you leave the properties; its categories are converted to links when you leave the note.", "500",
      String(settings.debounceDelay), (value) => {
        const num = parseInt(value, 10);
        settings.debounceDelay = isNaN(num) || num < 0 ? 500 : num;
      });

    // Template Section
    new Setting(containerEl).setName("Base template").setHeading();

    this.addTextSetting("Base template file path",
      "Path to a template file in your vault (e.g., Templates/category.base). If set, this file is used instead of the inline template below. Use {{categoryName}} as placeholder.",
      "Templates/category-template.base",
      settings.baseTemplatePath, (value) => (settings.baseTemplatePath = normalizeUserPath(value)));

    new Setting(containerEl)
      .setName("Base file template (fallback)")
      .setDesc("Inline template for new .base files. Used when no template file path is set. Use {{categoryName}} as placeholder.")
      .addTextArea((text) => {
        text
          .setPlaceholder(DEFAULT_BASE_TEMPLATE)
          .setValue(settings.baseTemplate)
          .onChange(async (value) => {
            settings.baseTemplate = value || DEFAULT_BASE_TEMPLATE;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 15;
        text.inputEl.cols = 50;
      });

    const resetBtn = containerEl.createEl("button", {
      text: "Reset to default template",
    });
    resetBtn.onclick = async () => {
      settings.baseTemplate = DEFAULT_BASE_TEMPLATE;
      await this.plugin.saveSettings();
      this.display();
    };

    // Commands Section
    new Setting(containerEl).setName("Commands").setHeading();
    containerEl.createEl("p", {
      text: "Open the command palette and search for 'Auto Categories' to access commands:",
      cls: "setting-item-description",
    });

    const list = containerEl.createEl("ul");
    for (const command of COMMANDS) {
      const li = list.createEl("li");
      li.createEl("strong", { text: command.name });
      li.appendText(` - ${command.description}`);
    }
  }
}
