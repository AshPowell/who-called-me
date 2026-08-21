'use strict';

const path = require('path');
const vscode = require('vscode');

const FIND_FILE_COMMAND_ID = 'whoCalledMe.findVueUsages';
const GO_TO_DEFINITION_COMMAND_ID = 'whoCalledMe.goToDefinition';
const FIND_BLADE_COMMAND_ID = 'whoCalledMe.findBladeUsages';
const CLEAR_CACHE_COMMAND_ID = 'whoCalledMe.clearCache';
const CONFIGURATION_SECTION = 'whoCalledMe';
const FILE_READ_CONCURRENCY = 20;
const MAXIMUM_CACHED_RESULTS = 50;
const COMPONENT_DOCUMENT_SELECTOR = [
    { language: 'vue' },
    { language: 'html' },
    { language: 'php' },
    { language: 'blade' },
    { language: 'javascript' },
    { language: 'javascriptreact' },
    { language: 'typescript' },
    { language: 'typescriptreact' },
    { pattern: '**/*.vue' },
    { pattern: '**/*.blade.php' }
];

class UsageCodeLensProvider {
    constructor() {
        this.counts = new Map();
        this.changeEmitter = new vscode.EventEmitter();
        this.onDidChangeCodeLenses = this.changeEmitter.event;
    }

    provideCodeLenses(document) {
        const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);

        if (!configuration.get('codeLens', true)) {
            return [];
        }

        const cached = this.counts.get(document.uri.toString());
        const isBlade = isBladeTemplateUri(document.uri);
        let title = isBlade ? 'Find template usages' : 'Find component usages';

        if (cached) {
            const suffix = cached.truncated ? '+' : '';
            const noun = cached.count === 1 && !cached.truncated ? 'usage' : 'usages';
            title = `${cached.count}${suffix} ${noun}`;
        }

        return [
            new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
                title,
                command: isBlade ? FIND_BLADE_COMMAND_ID : FIND_FILE_COMMAND_ID,
                arguments: [document.uri]
            })
        ];
    }

    setCount(uri, count, truncated) {
        this.counts.set(uri.toString(), { count, truncated });
        this.changeEmitter.fire();
    }

    refresh() {
        this.changeEmitter.fire();
    }

    clearCounts() {
        if (this.counts.size) {
            this.counts.clear();
            this.changeEmitter.fire();
        }
    }

    dispose() {
        this.changeEmitter.dispose();
    }
}

class ComponentDefinitionResolver {
    constructor() {
        this.cache = new Map();
    }

    provideDefinition(document, position, token) {
        const tag = getComponentTagAtPosition(document, position);

        if (!tag) {
            return undefined;
        }

        return this.resolve(document, tag.name, token);
    }

    resolve(document, tagName, token) {
        const key = `${document.uri.toString()}|${document.version}|${tagName}`;

        if (!this.cache.has(key)) {
            this.cache.set(key, resolveComponentDefinitions(document, tagName, token));
        }

        return this.cache.get(key).then((locations) => {
            if (token.isCancellationRequested) {
                this.cache.delete(key);
            }

            return locations;
        });
    }

    clear() {
        this.cache.clear();
    }
}

class WorkspaceSearchCache {
    constructor(configuration) {
        this.fileLists = new Map();
        this.fileContents = new Map();
        this.results = new Map();
        this.termFiles = new Map();
        this.fileTerms = new Map();
        this.dirtyFiles = new Set();
        this.largeFiles = new Set();
        this.fileVersions = new Map();
        this.indexUpdatePromise = Promise.resolve();
        this.generation = 0;
        this.currentBytes = 0;
        this.configure(configuration);
    }

    configure(configuration) {
        const enabled = configuration.get('cacheEnabled', true);
        const maximumMegabytes = Math.max(
            8,
            configuration.get('maxCacheSizeMegabytes', 128)
        );
        const maximumBytes = enabled ? maximumMegabytes * 1024 * 1024 : 0;

        if (this.maximumBytes !== maximumBytes) {
            this.maximumBytes = maximumBytes;
            this.clear();
        }
    }

    async findFiles(includeGlob, excludeGlob, token) {
        const key = `${includeGlob}\n${excludeGlob || ''}`;

        if (this.maximumBytes && this.fileLists.has(key)) {
            const files = this.fileLists.get(key);
            this.fileLists.delete(key);
            this.fileLists.set(key, files);
            return files;
        }

        const files = await vscode.workspace.findFiles(
            includeGlob,
            excludeGlob,
            undefined,
            token
        );

        if (this.maximumBytes && !token.isCancellationRequested) {
            this.fileLists.set(key, files);
        }

        return files;
    }

    getResult(options) {
        if (!this.maximumBytes) {
            return undefined;
        }

        const key = createSearchCacheKey(options);
        const result = this.results.get(key);

        if (!result) {
            return undefined;
        }

        this.results.delete(key);
        this.results.set(key, result);

        return { ...result, cached: true };
    }

    setResult(options, result) {
        if (!this.maximumBytes || result.cancelled) {
            return;
        }

        const key = createSearchCacheKey(options);
        this.results.delete(key);
        this.results.set(key, { ...result, cached: false });

        while (this.results.size > MAXIMUM_CACHED_RESULTS) {
            this.results.delete(this.results.keys().next().value);
        }
    }

    async getSearchableFile(uri, maximumFileSize, searchInComments) {
        const key = uri.toString();
        let entry = this.maximumBytes ? this.fileContents.get(key) : undefined;

        if (entry) {
            this.fileContents.delete(key);
            this.fileContents.set(key, entry);

            if (entry.skippedLargeFile || entry.binary) {
                return {
                    text: '',
                    searchableText: '',
                    skippedLargeFile: entry.skippedLargeFile
                };
            }

            if (!searchInComments && entry.maskedText === undefined) {
                this.removeFileEntry(key);
                entry.maskedText = maskComments(entry.text);
                entry.cacheBytes += entry.maskedText.length * 2;
                this.addFileEntry(key, entry);
            }

            return {
                text: entry.text,
                searchableText: searchInComments ? entry.text : entry.maskedText,
                skippedLargeFile: false
            };
        }

        const openDocument = vscode.workspace.textDocuments.find(
            (document) => document.uri.toString() === key
        );
        let text;
        let byteLength;
        let binary = false;

        if (openDocument) {
            text = openDocument.getText();
            byteLength = Buffer.byteLength(text, 'utf8');
        } else {
            const contents = await vscode.workspace.fs.readFile(uri);
            byteLength = contents.byteLength;
            binary = isLikelyBinary(contents);

            if (!binary && byteLength <= maximumFileSize) {
                text = Buffer.from(contents).toString('utf8');
            }
        }

        const skippedLargeFile = byteLength > maximumFileSize;

        if (binary || skippedLargeFile) {
            this.addFileEntry(key, {
                text: '',
                maskedText: '',
                binary,
                skippedLargeFile,
                cacheBytes: 64
            });

            return { text: '', searchableText: '', skippedLargeFile };
        }

        const maskedText = searchInComments ? undefined : maskComments(text);
        entry = {
            text,
            maskedText,
            binary: false,
            skippedLargeFile: false,
            cacheBytes: (text.length + (maskedText ? maskedText.length : 0)) * 2
        };
        this.addFileEntry(key, entry);

        return {
            text,
            searchableText: searchInComments ? text : maskedText,
            skippedLargeFile: false
        };
    }

    async getCandidateFiles(files, indexTerms, maximumFileSize, token, progress) {
        if (!this.maximumBytes) {
            return { files, skippedLargeFiles: 0 };
        }

        const update = async () => this.updateSearchIndex(
            files,
            maximumFileSize,
            token,
            progress
        );
        this.indexUpdatePromise = this.indexUpdatePromise.then(update, update);
        const skippedLargeFiles = await this.indexUpdatePromise;
        const normalisedTerms = new Set();

        for (const term of indexTerms) {
            addNormalisedIndexVariants(normalisedTerms, term);
        }

        if (!normalisedTerms.size) {
            return { files, skippedLargeFiles };
        }

        const candidateKeys = new Set();

        for (const term of normalisedTerms) {
            const matches = this.termFiles.get(term);

            if (matches) {
                matches.forEach((key) => candidateKeys.add(key));
            }
        }

        return {
            files: files.filter((uri) => candidateKeys.has(uri.toString())),
            skippedLargeFiles
        };
    }

    async updateSearchIndex(files, maximumFileSize, token, progress) {
        const generation = this.generation;
        const currentFiles = new Map(files.map((uri) => [uri.toString(), uri]));

        for (const key of this.fileTerms.keys()) {
            if (!currentFiles.has(key)) {
                this.removeIndexedFile(key);
                this.largeFiles.delete(key);
            }
        }

        const filesToIndex = files.filter((uri) => {
            const key = uri.toString();
            return !this.fileTerms.has(key) || this.dirtyFiles.has(key);
        });
        let skippedLargeFiles = 0;

        for (let offset = 0; offset < filesToIndex.length; offset += FILE_READ_CONCURRENCY) {
            if (token && token.isCancellationRequested) {
                break;
            }

            const batch = filesToIndex.slice(offset, offset + FILE_READ_CONCURRENCY);
            const entries = await Promise.all(batch.map(async (uri) => {
                const key = uri.toString();
                const version = this.fileVersions.get(key) || 0;
                const file = await this.getSearchableFile(uri, maximumFileSize, true);
                return { key, version, file };
            }));

            for (const entry of entries) {
                if (
                    this.generation !== generation
                    || (this.fileVersions.get(entry.key) || 0) !== entry.version
                ) {
                    continue;
                }

                this.removeIndexedFile(entry.key);
                this.addIndexedFile(entry.key, extractSearchIndexTerms(entry.file.text));
                this.dirtyFiles.delete(entry.key);

                if (entry.file.skippedLargeFile) {
                    this.largeFiles.add(entry.key);
                } else {
                    this.largeFiles.delete(entry.key);
                }
            }

            if (progress && filesToIndex.length) {
                progress.report({
                    message: `Indexing workspace: ${Math.min(offset + batch.length, filesToIndex.length)} of ${filesToIndex.length} changed files`
                });
            }
        }

        skippedLargeFiles = files.reduce(
            (count, uri) => count + (this.largeFiles.has(uri.toString()) ? 1 : 0),
            0
        );

        return skippedLargeFiles;
    }

    async warm(configuration) {
        if (!this.maximumBytes || !configuration.get('indexOnStartup', true)) {
            return;
        }

        const includeGlob = configuration.get('filesToInclude', '').trim() || '**/*';
        const excludeGlob = configuration.get(
            'filesToExclude',
            '**/{.git,node_modules,vendor,dist,build,coverage,.next,.nuxt}/**'
        ).trim() || undefined;
        const maximumFileSize = Math.max(
            1,
            configuration.get('maxFileSizeKilobytes', 2048)
        ) * 1024;
        const token = { isCancellationRequested: false };
        const files = await this.findFiles(includeGlob, excludeGlob, token);
        await this.getCandidateFiles(files, [], maximumFileSize, token);
    }

    addIndexedFile(key, terms) {
        this.fileTerms.set(key, terms);

        for (const term of terms) {
            let files = this.termFiles.get(term);

            if (!files) {
                files = new Set();
                this.termFiles.set(term, files);
            }

            files.add(key);
        }
    }

    removeIndexedFile(key) {
        const terms = this.fileTerms.get(key);

        if (!terms) {
            return;
        }

        for (const term of terms) {
            const files = this.termFiles.get(term);

            if (!files) {
                continue;
            }

            files.delete(key);

            if (!files.size) {
                this.termFiles.delete(term);
            }
        }

        this.fileTerms.delete(key);
    }

    invalidate(uri, fileSetChanged = false, shouldReindex = true) {
        const key = uri.toString();
        this.removeFileEntry(key);
        this.removeIndexedFile(key);
        this.largeFiles.delete(key);
        this.results.clear();
        this.fileVersions.set(key, (this.fileVersions.get(key) || 0) + 1);

        if (shouldReindex) {
            this.dirtyFiles.add(key);
        } else {
            this.dirtyFiles.delete(key);
        }

        if (fileSetChanged) {
            this.fileLists.clear();
        }
    }

    clear() {
        this.generation += 1;
        this.fileLists.clear();
        this.fileContents.clear();
        this.results.clear();
        this.termFiles.clear();
        this.fileTerms.clear();
        this.dirtyFiles.clear();
        this.largeFiles.clear();
        this.fileVersions.clear();
        this.currentBytes = 0;
    }

    addFileEntry(key, entry) {
        if (!this.maximumBytes || entry.cacheBytes > this.maximumBytes) {
            return;
        }

        this.removeFileEntry(key);
        this.fileContents.set(key, entry);
        this.currentBytes += entry.cacheBytes;

        while (this.currentBytes > this.maximumBytes && this.fileContents.size) {
            this.removeFileEntry(this.fileContents.keys().next().value);
        }
    }

    removeFileEntry(key) {
        const entry = this.fileContents.get(key);

        if (!entry) {
            return;
        }

        this.currentBytes -= entry.cacheBytes;
        this.fileContents.delete(key);
    }
}

function extractSearchIndexTerms(text) {
    const terms = new Set();
    const tagExpression = /<\/?\s*([A-Za-z][\w.:-]*)/g;
    const quotedExpression = /["']([^"'\r\n]{1,300})["']/g;
    const identifierExpression = /\b[A-Z][A-Za-z0-9_$]*\b/g;
    let match;

    while ((match = tagExpression.exec(text)) !== null) {
        addNormalisedIndexVariants(terms, match[1]);

        if (match[1].toLowerCase().startsWith('x-')) {
            addNormalisedIndexVariants(terms, match[1].slice(2));
        }
    }

    while ((match = quotedExpression.exec(text)) !== null) {
        if (/^[A-Za-z0-9_$@~./:-]+$/.test(match[1])) {
            addNormalisedIndexVariants(terms, match[1]);
        }
    }

    while ((match = identifierExpression.exec(text)) !== null) {
        addNormalisedIndexVariants(terms, match[0]);
    }

    return terms;
}

function addNormalisedIndexVariants(terms, value) {
    const cleanValue = String(value || '').split(/[?#]/)[0];
    const normalised = normaliseIndexTerm(cleanValue);

    if (normalised) {
        terms.add(normalised);
    }

    const baseName = cleanValue.split(/[\\/]/).pop().replace(
        /\.(?:blade\.php|vue|jsx?|tsx?|php)$/i,
        ''
    );
    const normalisedBaseName = normaliseIndexTerm(baseName);

    if (normalisedBaseName) {
        terms.add(normalisedBaseName);
    }
}

function normaliseIndexTerm(value) {
    return value.toLowerCase().replace(/[^a-z0-9_$]/g, '');
}

function activate(context) {
    const codeLensProvider = new UsageCodeLensProvider();
    const definitionResolver = new ComponentDefinitionResolver();
    const searchCache = new WorkspaceSearchCache(
        vscode.workspace.getConfiguration(CONFIGURATION_SECTION)
    );
    const fileCommand = vscode.commands.registerCommand(
        FIND_FILE_COMMAND_ID,
        (resource) => findUsages(resource, codeLensProvider, searchCache)
    );
    const definitionCommand = vscode.commands.registerCommand(
        GO_TO_DEFINITION_COMMAND_ID,
        () => goToComponentDefinition(definitionResolver)
    );
    const bladeCommand = vscode.commands.registerCommand(
        FIND_BLADE_COMMAND_ID,
        (resource) => findBladeUsages(resource, codeLensProvider, searchCache)
    );
    const clearCacheCommand = vscode.commands.registerCommand(
        CLEAR_CACHE_COMMAND_ID,
        () => {
            searchCache.clear();
            codeLensProvider.clearCounts();
            definitionResolver.clear();
            void vscode.window.showInformationMessage('Who Called Me? workspace cache cleared.');
        }
    );
    const codeLensRegistration = vscode.languages.registerCodeLensProvider(
        [
            { language: 'vue' },
            { pattern: '**/*.blade.php' }
        ],
        codeLensProvider
    );
    const definitionRegistration = vscode.languages.registerDefinitionProvider(
        COMPONENT_DOCUMENT_SELECTOR,
        definitionResolver
    );
    const warmSearchIndex = () => {
        void searchCache.warm(
            vscode.workspace.getConfiguration(CONFIGURATION_SECTION)
        ).catch(() => {
            // A usage search can build the index later if background warming fails.
        });
    };
    const warmTimer = setTimeout(warmSearchIndex, 500);
    const warmTimerDisposable = {
        dispose: () => clearTimeout(warmTimer)
    };
    const configurationListener = vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${CONFIGURATION_SECTION}.codeLens`)) {
            codeLensProvider.refresh();
        }

        if (event.affectsConfiguration(CONFIGURATION_SECTION)) {
            searchCache.clear();
            searchCache.configure(
                vscode.workspace.getConfiguration(CONFIGURATION_SECTION)
            );
            codeLensProvider.clearCounts();
            definitionResolver.clear();
            warmSearchIndex();
        }
    });
    const documentChangeListener = vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length) {
            searchCache.invalidate(event.document.uri);
            codeLensProvider.clearCounts();
            definitionResolver.clear();
        }
    });
    const fileCreateListener = vscode.workspace.onDidCreateFiles((event) => {
        event.files.forEach((uri) => searchCache.invalidate(uri, true));
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });
    const fileDeleteListener = vscode.workspace.onDidDeleteFiles((event) => {
        event.files.forEach((uri) => searchCache.invalidate(uri, true, false));
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });
    const fileRenameListener = vscode.workspace.onDidRenameFiles((event) => {
        event.files.forEach((item) => {
            searchCache.invalidate(item.oldUri, true, false);
            searchCache.invalidate(item.newUri, true);
        });
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });
    const fileWatcher = vscode.workspace.createFileSystemWatcher('**/*');
    const watchedFileChange = fileWatcher.onDidChange((uri) => {
        searchCache.invalidate(uri);
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });
    const watchedFileCreate = fileWatcher.onDidCreate((uri) => {
        searchCache.invalidate(uri, true);
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });
    const watchedFileDelete = fileWatcher.onDidDelete((uri) => {
        searchCache.invalidate(uri, true, false);
        codeLensProvider.clearCounts();
        definitionResolver.clear();
    });

    context.subscriptions.push(
        fileCommand,
        definitionCommand,
        bladeCommand,
        clearCacheCommand,
        codeLensRegistration,
        definitionRegistration,
        configurationListener,
        documentChangeListener,
        fileCreateListener,
        fileDeleteListener,
        fileRenameListener,
        fileWatcher,
        watchedFileChange,
        watchedFileCreate,
        watchedFileDelete,
        warmTimerDisposable,
        codeLensProvider
    );
}

async function goToComponentDefinition(definitionResolver) {
    const editor = vscode.window.activeTextEditor;

    if (!editor) {
        void vscode.window.showWarningMessage(
            'Open a file and place the cursor on a Vue component tag first.'
        );
        return;
    }

    const position = editor.selection.active;
    const tag = getComponentTagAtPosition(editor.document, position);

    if (!tag) {
        void vscode.window.showWarningMessage(
            'Place the cursor on a PascalCase or kebab-case Vue component tag first.'
        );
        return;
    }

    const cancellation = new vscode.CancellationTokenSource();
    const locations = await definitionResolver.resolve(
        editor.document,
        tag.name,
        cancellation.token
    );
    cancellation.dispose();

    await vscode.commands.executeCommand(
        'editor.action.goToLocations',
        editor.document.uri,
        position,
        locations,
        'gotoAndPeek',
        `No Vue component definition was found for <${tag.name}>.`
    );
}

async function findBladeUsages(resource, codeLensProvider, searchCache) {
    const uri = resolveBladeFileUri(resource);

    if (!uri) {
        void vscode.window.showWarningMessage(
            'Open or select a Blade template before finding its usages.'
        );
        return;
    }

    if (!vscode.workspace.workspaceFolders || !vscode.workspace.workspaceFolders.length) {
        void vscode.window.showWarningMessage(
            'Open a workspace folder before finding Blade template usages.'
        );
        return;
    }

    const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);
    const descriptor = getBladeViewDescriptor(
        uri,
        configuration.get('bladeViewRoots', ['resources/views'])
    );

    if (!descriptor.viewNames.length && !descriptor.componentNames.length) {
        void vscode.window.showErrorMessage(
            `Could not derive a Laravel view name from ${path.posix.basename(uri.path)}.`
        );
        return;
    }

    const filesToInclude = configuration.get('filesToInclude', '').trim() || '**/*';
    const filesToExclude = configuration.get(
        'filesToExclude',
        '**/{.git,node_modules,vendor,dist,build,coverage,.next,.nuxt}/**'
    ).trim();
    const maximumFileSize = Math.max(
        1,
        configuration.get('maxFileSizeKilobytes', 2048)
    ) * 1024;
    const maximumResults = Math.max(1, configuration.get('maxResults', 2000));
    const displayName = descriptor.componentNames.length
        ? `<x-${descriptor.componentNames[0]}>`
        : descriptor.viewNames[0];

    try {
        const result = await findUsageLocations({
            customPattern: createBladeUsagePattern(descriptor),
            namePairs: [],
            componentFileNames: [],
            filesToInclude,
            filesToExclude: filesToExclude || undefined,
            maximumFileSize,
            maximumResults,
            includeScriptReferences: false,
            searchInComments: configuration.get('searchInComments', false),
            indexTerms: createBladeIndexTerms(descriptor),
            searchCache,
            displayName
        });

        if (result.cancelled) {
            return;
        }

        if (!result.locations.length) {
            codeLensProvider.setCount(uri, 0, false);
            void vscode.window.showInformationMessage(
                `No usages of Blade view ${displayName} were found.`
            );
            return;
        }

        await vscode.window.showTextDocument(uri, { preview: true });
        await vscode.commands.executeCommand(
            'editor.action.peekLocations',
            uri,
            new vscode.Position(0, 0),
            result.locations,
            'peek'
        );

        codeLensProvider.setCount(uri, result.locations.length, result.truncated);
        void vscode.window.setStatusBarMessage(
            `${result.truncated ? 'Showing the first ' : 'Found '}${result.locations.length} usage(s) of Blade view ${displayName}.${result.cached ? ' Loaded from cache.' : ''}`,
            6000
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(
            `Could not find Blade template usages: ${message}`
        );
    }
}

function getBladeViewDescriptor(uri, configuredRoots) {
    const viewNames = [];
    const componentNames = [];
    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    const roots = Array.isArray(configuredRoots) && configuredRoots.length
        ? configuredRoots
        : ['resources/views'];

    for (const folder of workspaceFolders) {
        for (const configuredRoot of roots) {
            const rootPath = configuredRoot.startsWith('/')
                ? path.posix.normalize(configuredRoot)
                : path.posix.normalize(path.posix.join(folder.uri.path, configuredRoot));
            const prefix = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;

            if (!uri.path.startsWith(prefix)) {
                continue;
            }

            const relativePath = uri.path
                .slice(prefix.length)
                .replace(/\.blade\.php$/i, '');
            const segments = relativePath.split('/').filter(Boolean);

            if (!segments.length) {
                continue;
            }

            viewNames.push(segments.join('.'));

            if (segments[0] === 'vendor' && segments.length > 2) {
                viewNames.push(`${segments[1]}::${segments.slice(2).join('.')}`);
            }

            if (segments[0] === 'components' && segments.length > 1) {
                const componentSegments = segments.slice(1);
                componentNames.push(componentSegments.join('.'));
                componentNames.push(componentSegments.join('-'));
            }
        }
    }

    if (!viewNames.length) {
        viewNames.push(path.posix.basename(uri.path).replace(/\.blade\.php$/i, ''));
    }

    return {
        viewNames: unique(viewNames),
        componentNames: unique(componentNames)
    };
}

function createBladeUsagePattern(descriptor) {
    const viewVariants = createBladeViewVariants(descriptor);

    const escapedViews = viewVariants
        .map(escapeRegularExpression)
        .join('|');
    const quotedView = `[\"'](?:${escapedViews})[\"']`;
    const patterns = [
        `@(?:include|includeIf|extends|component|each)\\s*\\(\\s*${quotedView}`,
        `@(?:includeWhen|includeUnless)\\s*\\([^\\r\\n,]+,\\s*${quotedView}`,
        `@includeFirst\\s*\\(\\s*\\[[^\\]\\r\\n]*${quotedView}`,
        `\\b(?:view|View::(?:make|exists|composer|creator))\\s*\\(\\s*${quotedView}`,
        `\\bView::(?:first|composer|creator)\\s*\\(\\s*\\[[^\\]\\r\\n]*${quotedView}`,
        `\\bRoute::view\\s*\\([^\\r\\n,]+,\\s*${quotedView}`,
        `\\bMail::(?:send|queue)\\s*\\(\\s*${quotedView}`,
        `\\bMail::later\\s*\\([^\\r\\n,]+,\\s*${quotedView}`,
        `(?:->(?:view|markdown|text|html|render)|\\b(?:view|markdown|text|html)\\s*:)\\s*\\(?\\s*${quotedView}`,
        `\\bassertViewIs\\s*\\(\\s*${quotedView}`
    ];

    if (descriptor.componentNames.length) {
        const componentNames = descriptor.componentNames
            .map(escapeRegularExpression)
            .join('|');
        patterns.push(`<[\\t ]*x-(?:${componentNames})(?=[\\t />])`);
        patterns.push(
            `<[\\t ]*x-dynamic-component\\b[^>]*\\bcomponent\\s*=\\s*[\"'](?:${componentNames})[\"']`
        );
    }

    return `(?:${patterns.join('|')})`;
}

function createBladeViewVariants(descriptor) {
    const viewVariants = [];

    for (const viewName of descriptor.viewNames) {
        viewVariants.push(viewName);

        if (viewName.includes('::')) {
            const parts = viewName.split('::');
            viewVariants.push(`${parts[0]}::${parts[1].replace(/\./g, '/')}`);
        } else {
            viewVariants.push(viewName.replace(/\./g, '/'));
        }
    }

    return unique(viewVariants);
}

function createBladeIndexTerms(descriptor) {
    return unique(
        createBladeViewVariants(descriptor).concat(
            descriptor.componentNames,
            descriptor.componentNames.map((name) => `x-${name}`)
        )
    );
}

async function resolveComponentDefinitions(document, tagName, token) {
    const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);
    const excludeGlob = configuration.get(
        'filesToExclude',
        '**/{.git,node_modules,vendor,dist,build,coverage,.next,.nuxt}/**'
    ).trim() || undefined;
    const maximumFiles = Math.max(
        1,
        configuration.get('maxDefinitionFiles', 12000)
    );

    if (tagName.toLowerCase().startsWith('x-')) {
        return resolveBladeComponentDefinitions(
            tagName,
            configuration,
            excludeGlob,
            maximumFiles,
            token
        );
    }

    const targetIdentifiers = findRegisteredComponentIdentifiers(document.getText(), tagName);
    const importedDefinitions = await findImportedComponentDefinitions(
        document,
        targetIdentifiers,
        token
    );

    if (importedDefinitions.length) {
        return importedDefinitions;
    }

    if (configuration.get('scanComponentsDts', true)) {
        const declaredDefinitions = await findComponentsDtsDefinitions(
            tagName,
            configuration.get('componentsDtsGlob', '**/components.d.ts'),
            excludeGlob,
            token
        );

        if (declaredDefinitions.length) {
            return declaredDefinitions;
        }
    }

    const componentFiles = await vscode.workspace.findFiles(
        configuration.get('definitionGlob', '**/*.vue'),
        excludeGlob,
        maximumFiles,
        token
    );
    const conventionMatches = componentFiles
        .filter((uri) => componentFileMatchesTag(
            uri,
            tagName,
            configuration.get('useParentDirectoryForIndexFiles', true)
        ))
        .map((uri) => new vscode.Location(uri, new vscode.Position(0, 0)));

    if (conventionMatches.length) {
        return uniqueLocations(conventionMatches);
    }

    const declaredNameMatches = [];

    for (let offset = 0; offset < componentFiles.length; offset += FILE_READ_CONCURRENCY) {
        if (token.isCancellationRequested) {
            return [];
        }

        const batch = componentFiles.slice(offset, offset + FILE_READ_CONCURRENCY);
        const namesByFile = await Promise.all(batch.map(findDeclaredComponentNames));

        for (let index = 0; index < batch.length; index += 1) {
            if (namesByFile[index].some((name) => componentNamesMatch(name, tagName))) {
                declaredNameMatches.push(
                    new vscode.Location(batch[index], new vscode.Position(0, 0))
                );
            }
        }
    }

    return uniqueLocations(declaredNameMatches);
}

async function resolveBladeComponentDefinitions(
    tagName,
    configuration,
    excludeGlob,
    maximumFiles,
    token
) {
    const requestedName = tagName.slice(2);

    if (requestedName === 'dynamic-component') {
        return [];
    }

    const files = await vscode.workspace.findFiles(
        configuration.get('bladeDefinitionGlob', '**/*.blade.php'),
        excludeGlob,
        maximumFiles,
        token
    );
    const roots = configuration.get('bladeViewRoots', ['resources/views']);
    const locations = files
        .filter((uri) => {
            const descriptor = getBladeViewDescriptor(uri, roots);

            return descriptor.componentNames.some(
                (componentName) => componentNamesMatch(componentName, requestedName)
            );
        })
        .map((uri) => new vscode.Location(uri, new vscode.Position(0, 0)));

    return uniqueLocations(locations);
}

function findRegisteredComponentIdentifiers(text, tagName) {
    const searchableText = maskComments(text);
    const tagPascal = toPascalCase(tagName);
    const identifiers = [tagPascal];
    const blocks = /\bcomponents\s*:\s*\{([^}]{0,8000})\}/g;
    let match;

    while ((match = blocks.exec(searchableText)) !== null) {
        const entries = /(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$-]*))\s*:\s*([A-Za-z_$][\w$]*)/g;
        let entry;

        while ((entry = entries.exec(match[1])) !== null) {
            const registeredName = entry[1] || entry[2];

            if (componentNamesMatch(registeredName, tagName)) {
                identifiers.push(entry[3]);
            }
        }
    }

    const registrations = /\b(?:app|Vue)\.component\(\s*['"]([^'"]+)['"]\s*,\s*([A-Za-z_$][\w$]*)/g;

    while ((match = registrations.exec(searchableText)) !== null) {
        if (componentNamesMatch(match[1], tagName)) {
            identifiers.push(match[2]);
        }
    }

    return unique(identifiers);
}

async function findImportedComponentDefinitions(document, targetIdentifiers, token) {
    const text = maskComments(document.getText());
    const modulePaths = [];
    const defaultImports = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s*['"]([^'"]+)['"]/g;
    let match;

    while ((match = defaultImports.exec(text)) !== null) {
        if (targetIdentifiers.includes(match[1])) {
            modulePaths.push(match[2]);
        }
    }

    const dynamicImports = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:defineAsyncComponent\s*\(\s*)?(?:\(\s*\)\s*=>\s*)?(?:require|import)\s*\(\s*['"]([^'"]+)['"]/g;

    while ((match = dynamicImports.exec(text)) !== null) {
        if (targetIdentifiers.includes(match[1])) {
            modulePaths.push(match[2]);
        }
    }

    const locations = [];

    for (const modulePath of unique(modulePaths)) {
        if (token.isCancellationRequested) {
            return [];
        }

        const resolvedUris = await resolveVueModuleUris(modulePath, document.uri);

        for (const uri of resolvedUris) {
            locations.push(new vscode.Location(uri, new vscode.Position(0, 0)));
        }
    }

    return uniqueLocations(locations);
}

async function findComponentsDtsDefinitions(tagName, includeGlob, excludeGlob, token) {
    const files = await vscode.workspace.findFiles(includeGlob, excludeGlob, 50, token);
    const locations = [];

    for (const uri of files) {
        try {
            const contents = await vscode.workspace.fs.readFile(uri);

            if (contents.byteLength > 1024 * 1024 || isLikelyBinary(contents)) {
                continue;
            }

            const text = maskComments(Buffer.from(contents).toString('utf8'));
            const expression = /(?:^|\n)\s*(?:readonly\s+)?(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$-]*))\??\s*:\s*typeof\s+import\(\s*['"]([^'"]+)['"]\s*\)/g;
            let match;

            while ((match = expression.exec(text)) !== null) {
                const registeredName = match[1] || match[2];

                if (!componentNamesMatch(registeredName, tagName)) {
                    continue;
                }

                const resolvedUris = await resolveVueModuleUris(match[3], uri);

                for (const resolvedUri of resolvedUris) {
                    locations.push(
                        new vscode.Location(resolvedUri, new vscode.Position(0, 0))
                    );
                }
            }
        } catch (_error) {
            // Ignore declaration files which cannot be read.
        }
    }

    return uniqueLocations(locations);
}

async function resolveVueModuleUris(modulePath, sourceUri) {
    const cleanPath = modulePath.split(/[?#]/)[0];
    const baseUris = [];

    if (cleanPath.startsWith('.')) {
        baseUris.push(sourceUri.with({
            path: path.posix.normalize(
                path.posix.join(path.posix.dirname(sourceUri.path), cleanPath)
            )
        }));
    } else {
        const workspaceFolders = vscode.workspace.workspaceFolders || [];

        for (const folder of workspaceFolders) {
            if (cleanPath.startsWith('@/')) {
                baseUris.push(folder.uri.with({
                    path: path.posix.join(folder.uri.path, 'src', cleanPath.slice(2))
                }));
            } else if (cleanPath.startsWith('~/')) {
                baseUris.push(folder.uri.with({
                    path: path.posix.join(folder.uri.path, cleanPath.slice(2))
                }));
            } else if (cleanPath.startsWith('/')) {
                baseUris.push(folder.uri.with({
                    path: path.posix.join(folder.uri.path, cleanPath.slice(1))
                }));
            }
        }
    }

    const candidates = [];

    for (const baseUri of baseUris) {
        if (path.posix.extname(baseUri.path).toLowerCase() === '.vue') {
            candidates.push(baseUri);
        } else if (!path.posix.extname(baseUri.path)) {
            candidates.push(baseUri.with({ path: `${baseUri.path}.vue` }));
            candidates.push(baseUri.with({ path: path.posix.join(baseUri.path, 'index.vue') }));
        }
    }

    const existing = [];

    for (const candidate of candidates) {
        try {
            const stat = await vscode.workspace.fs.stat(candidate);

            if (stat.type === vscode.FileType.File) {
                existing.push(candidate);
            }
        } catch (_error) {
            // Try the next candidate.
        }
    }

    return uniqueUris(existing);
}

function componentFileMatchesTag(uri, tagName, useParentDirectoryForIndexFiles) {
    return componentNamesMatch(
        getComponentName(uri, useParentDirectoryForIndexFiles),
        tagName
    );
}

function componentNamesMatch(left, right) {
    return toPascalCase(left) === toPascalCase(right);
}

function uniqueLocations(locations) {
    const seen = new Set();

    return locations.filter((location) => {
        const key = location.uri.toString();

        if (seen.has(key)) {
            return false;
        }

        seen.add(key);
        return true;
    });
}

function uniqueUris(uris) {
    const seen = new Set();

    return uris.filter((uri) => {
        const key = uri.toString();

        if (seen.has(key)) {
            return false;
        }

        seen.add(key);
        return true;
    });
}

async function findUsages(resource, codeLensProvider, searchCache) {
    const uri = resolveVueFileUri(resource);

    if (!uri) {
        void vscode.window.showWarningMessage(
            'Open or select a Vue component file before finding its usages.'
        );
        return;
    }

    if (!vscode.workspace.workspaceFolders || !vscode.workspace.workspaceFolders.length) {
        void vscode.window.showWarningMessage(
            'Open a workspace folder before finding Vue component usages.'
        );
        return;
    }

    const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);
    const context = await createSearchContext(uri, configuration);

    if (!context.namePairs.length) {
        void vscode.window.showErrorMessage(
            `Could not derive a component name from ${path.posix.basename(uri.path)}.`
        );
        return;
    }

    const filesToInclude = configuration.get('filesToInclude', '').trim() || '**/*';
    const filesToExclude = configuration.get(
        'filesToExclude',
        '**/{.git,node_modules,vendor,dist,build,coverage,.next,.nuxt}/**'
    ).trim();
    const maximumFileSize = Math.max(
        1,
        configuration.get('maxFileSizeKilobytes', 2048)
    ) * 1024;
    const maximumResults = Math.max(1, configuration.get('maxResults', 2000));

    try {
        if (
            context.componentUri
            && configuration.get('scanComponentsDts', true)
        ) {
            const aliases = await findComponentsDtsAliases(
                context.componentUri,
                configuration.get('componentsDtsGlob', '**/components.d.ts'),
                filesToExclude || undefined
            );

            for (const alias of aliases) {
                addNamePair(context.namePairs, alias);
            }
        }

        const result = await findUsageLocations({
            namePairs: context.namePairs,
            componentFileNames: context.componentFileNames,
            filesToInclude,
            filesToExclude: filesToExclude || undefined,
            maximumFileSize,
            maximumResults,
            includeScriptReferences: configuration.get('includeScriptReferences', true),
            searchInComments: configuration.get('searchInComments', false),
            indexTerms: context.namePairs.reduce(
                (terms, pair) => terms.concat(pair.pascal, pair.kebab),
                context.componentFileNames.slice()
            ),
            searchCache,
            displayName: context.displayName
        });

        if (result.cancelled) {
            return;
        }

        if (!result.locations.length) {
            void vscode.window.showInformationMessage(
                `No usages of ${context.displayName} were found.`
            );

            if (context.componentUri) {
                codeLensProvider.setCount(context.componentUri, 0, false);
            }
            return;
        }

        await vscode.window.showTextDocument(uri, { preview: true });
        await vscode.commands.executeCommand(
            'editor.action.peekLocations',
            uri,
            new vscode.Position(0, 0),
            result.locations,
            'peek'
        );

        if (context.componentUri) {
            codeLensProvider.setCount(
                context.componentUri,
                result.locations.length,
                result.truncated
            );
        }

        const statusParts = [
            `${result.truncated ? 'Showing the first ' : 'Found '}${result.locations.length} usage(s) of ${context.displayName}.${result.cached ? ' Loaded from cache.' : ''}`
        ];

        if (result.skippedLargeFiles) {
            statusParts.push(`${result.skippedLargeFiles} large file(s) were skipped.`);
        }

        void vscode.window.setStatusBarMessage(statusParts.join(' '), 6000);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(
            `Could not find Vue component usages: ${message}`
        );
    }
}

async function createSearchContext(uri, configuration) {
    const namePairs = [];

    const componentName = getComponentName(
        uri,
        configuration.get('useParentDirectoryForIndexFiles', true)
    );
    addNamePair(namePairs, componentName);

    const declaredNames = await findDeclaredComponentNames(uri);

    for (const declaredName of declaredNames) {
        addNamePair(namePairs, declaredName);
    }

    return {
        componentUri: uri,
        componentFileNames: [path.posix.basename(uri.path, path.posix.extname(uri.path))],
        displayName: `${toPascalCase(componentName)} (<${toKebabCase(componentName)}>)`,
        namePairs
    };
}

function getComponentTagAtPosition(document, position) {
    const line = document.lineAt(position.line).text;
    const expression = /<\/?\s*([A-Za-z][\w.:-]*)/g;
    let match;

    while ((match = expression.exec(line)) !== null) {
        const nameOffset = match[0].lastIndexOf(match[1]);
        const start = match.index + nameOffset;
        const end = start + match[1].length;

        if (
            position.character >= start
            && position.character <= end
            && isLikelyComponentTag(match[1])
        ) {
            return {
                name: match[1],
                range: new vscode.Range(position.line, start, position.line, end)
            };
        }
    }

    return undefined;
}

function isLikelyComponentTag(tag) {
    return /^[A-Z]/.test(tag) || tag.includes('-') || tag.includes('.');
}

async function findDeclaredComponentNames(uri) {
    try {
        const contents = await vscode.workspace.fs.readFile(uri);
        const text = maskComments(Buffer.from(contents).toString('utf8')).slice(0, 50000);
        const expressions = [
            /\bdefineOptions\s*\(\s*\{[\s\S]{0,4000}?\bname\s*:\s*['"]([^'"]+)['"]/g,
            /\bexport\s+default\s+(?:defineComponent\s*\(\s*)?\{[\s\S]{0,8000}?\bname\s*:\s*['"]([^'"]+)['"]/g
        ];
        const names = [];

        for (const expression of expressions) {
            let match;

            while ((match = expression.exec(text)) !== null) {
                names.push(match[1]);
            }
        }

        return names;
    } catch (_error) {
        return [];
    }
}

async function findComponentsDtsAliases(componentUri, includeGlob, excludeGlob) {
    const files = await vscode.workspace.findFiles(includeGlob, excludeGlob, 50);
    const aliases = [];

    for (const uri of files) {
        try {
            const contents = await vscode.workspace.fs.readFile(uri);

            if (contents.byteLength > 1024 * 1024 || isLikelyBinary(contents)) {
                continue;
            }

            const text = maskComments(Buffer.from(contents).toString('utf8'));
            const expression = /(?:^|\n)\s*(?:readonly\s+)?(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$-]*))\??\s*:\s*typeof\s+import\(\s*['"]([^'"]+)['"]\s*\)/g;
            let match;

            while ((match = expression.exec(text)) !== null) {
                if (componentImportMatches(match[3], uri, componentUri)) {
                    aliases.push(match[1] || match[2]);
                }
            }
        } catch (_error) {
            // Ignore declaration files which cannot be read.
        }
    }

    return aliases;
}

function componentImportMatches(importPath, declarationUri, componentUri) {
    const cleanImportPath = importPath.split(/[?#]/)[0];
    const componentPath = path.posix.normalize(componentUri.path);

    if (cleanImportPath.startsWith('.')) {
        let resolvedPath = path.posix.normalize(
            path.posix.join(path.posix.dirname(declarationUri.path), cleanImportPath)
        );

        if (!path.posix.extname(resolvedPath)) {
            resolvedPath += '.vue';
        }

        if (resolvedPath === componentPath) {
            return true;
        }
    }

    const importedBaseName = path.posix.basename(cleanImportPath).replace(/\.vue$/i, '');
    const componentBaseName = path.posix.basename(componentPath).replace(/\.vue$/i, '');

    return importedBaseName === componentBaseName;
}

function createSearchCacheKey(options) {
    return JSON.stringify({
        filesToInclude: options.filesToInclude,
        filesToExclude: options.filesToExclude || '',
        maximumFileSize: options.maximumFileSize,
        maximumResults: options.maximumResults,
        searchInComments: options.searchInComments,
        includeScriptReferences: options.includeScriptReferences,
        customPattern: options.customPattern || '',
        indexTerms: options.indexTerms,
        namePairs: options.namePairs,
        componentFileNames: options.componentFileNames
    });
}

async function findUsageLocations(options) {
    const cachedResult = options.searchCache.getResult(options);

    if (cachedResult) {
        return cachedResult;
    }

    const result = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `Finding usages of ${options.displayName}`,
            cancellable: true
        },
        async (progress, token) => {
            const workspaceFiles = await options.searchCache.findFiles(
                options.filesToInclude,
                options.filesToExclude,
                token
            );
            const candidates = await options.searchCache.getCandidateFiles(
                workspaceFiles,
                options.indexTerms,
                options.maximumFileSize,
                token,
                progress
            );
            const files = candidates.files;
            const locations = [];
            let skippedLargeFiles = candidates.skippedLargeFiles;
            let truncated = false;

            for (let offset = 0; offset < files.length; offset += FILE_READ_CONCURRENCY) {
                if (token.isCancellationRequested) {
                    return {
                        cancelled: true,
                        locations: [],
                        skippedLargeFiles,
                        truncated: false
                    };
                }

                const batch = files.slice(offset, offset + FILE_READ_CONCURRENCY);
                const batchResults = await Promise.all(
                    batch.map((file) => findMatchesInFile(file, options))
                );

                for (const batchResult of batchResults) {
                    locations.push(...batchResult.locations);
                }

                const completed = Math.min(offset + batch.length, files.length);
                progress.report({
                    increment: files.length ? (batch.length / files.length) * 100 : 100,
                    message: `${completed} of ${files.length} candidate files`
                });

                if (locations.length >= options.maximumResults) {
                    truncated = locations.length > options.maximumResults || completed < files.length;
                    locations.length = Math.min(locations.length, options.maximumResults);
                    break;
                }
            }

            locations.sort(compareLocations);

            return {
                cancelled: false,
                locations,
                skippedLargeFiles,
                truncated,
                cached: false
            };
        }
    );

    options.searchCache.setResult(options, result);
    return result;
}

async function findMatchesInFile(uri, options) {
    try {
        const file = await options.searchCache.getSearchableFile(
            uri,
            options.maximumFileSize,
            options.searchInComments
        );

        if (file.skippedLargeFile) {
            return { locations: [], skippedLargeFile: true };
        }

        const { text, searchableText } = file;
        const namePairs = options.namePairs.slice();
        let pattern = options.customPattern;

        if (!pattern) {
            const aliases = findLocalAliases(
                searchableText,
                namePairs,
                options.componentFileNames
            );

            for (const alias of aliases) {
                addNamePair(namePairs, alias);
            }

            pattern = createUsagePattern(namePairs, options.includeScriptReferences);
        }
        const expression = new RegExp(pattern, 'g');
        const lineStarts = getLineStarts(text);
        const matchedLines = new Set();
        const locations = [];
        let match;

        while ((match = expression.exec(searchableText)) !== null) {
            const start = positionAt(lineStarts, match.index);

            if (!matchedLines.has(start.line)) {
                const end = positionAt(lineStarts, match.index + match[0].length);
                locations.push(new vscode.Location(uri, new vscode.Range(start, end)));
                matchedLines.add(start.line);
            }

            if (!match[0].length) {
                expression.lastIndex += 1;
            }
        }

        return { locations, skippedLargeFile: false };
    } catch (_error) {
        return { locations: [], skippedLargeFile: false };
    }
}

function findLocalAliases(text, namePairs, componentFileNames) {
    const aliases = [];
    const identifiers = namePairs.map((pair) => pair.pascal).filter(Boolean);
    const identifierPattern = identifiers.map(escapeRegularExpression).join('|');
    const directImport = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s*['"]([^'"]+)['"]/g;
    let match;

    while ((match = directImport.exec(text)) !== null) {
        if (isComponentModulePath(match[2], componentFileNames, namePairs)) {
            aliases.push(match[1]);
        }
    }

    const namedImport = /\bimport\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g;

    while ((match = namedImport.exec(text)) !== null) {
        const specifiers = match[1].split(',');

        for (const specifier of specifiers) {
            const parts = specifier
                .trim()
                .replace(/^type\s+/, '')
                .split(/\s+as\s+/i);

            if (identifiers.includes(parts[0]) && parts[1]) {
                aliases.push(parts[1].trim());
            }
        }
    }

    const dynamicImport = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:defineAsyncComponent\s*\(\s*)?(?:\(\s*\)\s*=>\s*)?(?:require|import)\s*\(\s*['"]([^'"]+)['"]/g;

    while ((match = dynamicImport.exec(text)) !== null) {
        if (isComponentModulePath(match[2], componentFileNames, namePairs)) {
            aliases.push(match[1]);
        }
    }

    if (identifierPattern) {
        const componentBlocks = /\bcomponents\s*:\s*\{([^}]{0,8000})\}/g;

        while ((match = componentBlocks.exec(text)) !== null) {
            const propertyExpression = new RegExp(
                `(?:['"]([^'"]+)['"]|([A-Za-z_$][\\w$-]*))\\s*:\\s*(?:${identifierPattern})\\b`,
                'g'
            );
            let propertyMatch;

            while ((propertyMatch = propertyExpression.exec(match[1])) !== null) {
                aliases.push(propertyMatch[1] || propertyMatch[2]);
            }
        }

        const registrationExpression = new RegExp(
            `\\b(?:app|Vue)\\.component\\(\\s*['"]([^'"]+)['"]\\s*,\\s*(?:${identifierPattern})\\b`,
            'g'
        );

        while ((match = registrationExpression.exec(text)) !== null) {
            aliases.push(match[1]);
        }
    }

    return aliases;
}

function isComponentModulePath(modulePath, componentFileNames, namePairs) {
    const cleanPath = modulePath.split(/[?#]/)[0];
    const baseName = path.posix.basename(cleanPath).replace(/\.(?:vue|js|jsx|ts|tsx)$/i, '');
    const expectedNames = componentFileNames.concat(
        namePairs.reduce((names, pair) => names.concat(pair.pascal, pair.kebab), [])
    );

    return expectedNames.includes(baseName);
}

function maskComments(text) {
    const characters = text.split('');
    let state = 'normal';
    let quote = '';

    for (let index = 0; index < characters.length; index += 1) {
        const current = characters[index];
        const next = characters[index + 1];

        if (state === 'lineComment') {
            if (current === '\n' || current === '\r') {
                state = 'normal';
            } else {
                characters[index] = ' ';
            }
            continue;
        }

        if (state === 'blockComment') {
            if (current === '*' && next === '/') {
                characters[index] = ' ';
                characters[index + 1] = ' ';
                index += 1;
                state = 'normal';
            } else if (current !== '\n' && current !== '\r') {
                characters[index] = ' ';
            }
            continue;
        }

        if (state === 'htmlComment') {
            if (current === '-' && next === '-' && characters[index + 2] === '>') {
                characters[index] = ' ';
                characters[index + 1] = ' ';
                characters[index + 2] = ' ';
                index += 2;
                state = 'normal';
            } else if (current !== '\n' && current !== '\r') {
                characters[index] = ' ';
            }
            continue;
        }

        if (state === 'bladeComment') {
            if (
                current === '-'
                && next === '-'
                && characters[index + 2] === '}'
                && characters[index + 3] === '}'
            ) {
                characters[index] = ' ';
                characters[index + 1] = ' ';
                characters[index + 2] = ' ';
                characters[index + 3] = ' ';
                index += 3;
                state = 'normal';
            } else if (current !== '\n' && current !== '\r') {
                characters[index] = ' ';
            }
            continue;
        }

        if (state === 'string') {
            if (current === '\\') {
                index += 1;
            } else if (current === quote) {
                state = 'normal';
                quote = '';
            }
            continue;
        }

        if (current === '{' && text.slice(index, index + 4) === '{{--') {
            characters[index] = ' ';
            characters[index + 1] = ' ';
            characters[index + 2] = ' ';
            characters[index + 3] = ' ';
            index += 3;
            state = 'bladeComment';
        } else if (current === '<' && text.slice(index, index + 4) === '<!--') {
            characters[index] = ' ';
            characters[index + 1] = ' ';
            characters[index + 2] = ' ';
            characters[index + 3] = ' ';
            index += 3;
            state = 'htmlComment';
        } else if (current === '/' && next === '/') {
            characters[index] = ' ';
            characters[index + 1] = ' ';
            index += 1;
            state = 'lineComment';
        } else if (current === '/' && next === '*') {
            characters[index] = ' ';
            characters[index + 1] = ' ';
            index += 1;
            state = 'blockComment';
        } else if (current === '"' || current === "'" || current === '`') {
            state = 'string';
            quote = current;
        }
    }

    return characters.join('');
}

function isLikelyBinary(contents) {
    const bytesToInspect = Math.min(contents.byteLength, 8000);

    for (let index = 0; index < bytesToInspect; index += 1) {
        if (contents[index] === 0) {
            return true;
        }
    }

    return false;
}

function getLineStarts(text) {
    const starts = [0];

    for (let index = 0; index < text.length; index += 1) {
        if (text.charCodeAt(index) === 10) {
            starts.push(index + 1);
        }
    }

    return starts;
}

function positionAt(lineStarts, offset) {
    let low = 0;
    let high = lineStarts.length - 1;

    while (low <= high) {
        const middle = Math.floor((low + high) / 2);

        if (lineStarts[middle] > offset) {
            high = middle - 1;
        } else {
            low = middle + 1;
        }
    }

    const line = Math.max(0, high);

    return new vscode.Position(line, offset - lineStarts[line]);
}

function compareLocations(left, right) {
    const pathComparison = left.uri.toString().localeCompare(right.uri.toString());

    if (pathComparison) {
        return pathComparison;
    }

    return left.range.start.compareTo(right.range.start);
}

function resolveBladeFileUri(resource) {
    const uri = resource instanceof vscode.Uri
        ? resource
        : getActiveEditorUri();

    return isBladeTemplateUri(uri) ? uri : undefined;
}

function isBladeTemplateUri(uri) {
    return Boolean(uri && uri.path.toLowerCase().endsWith('.blade.php'));
}

function resolveVueFileUri(resource) {
    const uri = resource instanceof vscode.Uri
        ? resource
        : getActiveEditorUri();

    if (!uri || path.posix.extname(uri.path).toLowerCase() !== '.vue') {
        return undefined;
    }

    return uri;
}

function getActiveEditorUri() {
    const editor = vscode.window.activeTextEditor;

    return editor ? editor.document.uri : undefined;
}

function getComponentName(uri, useParentDirectoryForIndexFiles) {
    const extension = path.posix.extname(uri.path);
    const fileName = path.posix.basename(uri.path, extension);

    if (useParentDirectoryForIndexFiles && fileName.toLowerCase() === 'index') {
        return path.posix.basename(path.posix.dirname(uri.path));
    }

    return fileName;
}

function splitIntoWords(value) {
    return value
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z\d]+/)
        .filter(Boolean);
}

function toPascalCase(value) {
    return splitIntoWords(value)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join('');
}

function toKebabCase(value) {
    return splitIntoWords(value)
        .map((word) => word.toLowerCase())
        .join('-');
}

function addNamePair(namePairs, value) {
    const pascal = toPascalCase(value);
    const kebab = toKebabCase(value);

    if (!pascal || !kebab) {
        return;
    }

    if (!namePairs.some((pair) => pair.pascal === pascal && pair.kebab === kebab)) {
        namePairs.push({ pascal, kebab });
    }
}

function escapeRegularExpression(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createUsagePattern(namePairs, includeScriptReferences) {
    const pascalNames = unique(
        namePairs.map((pair) => escapeRegularExpression(pair.pascal))
    );
    const kebabNames = unique(
        namePairs.map((pair) => escapeRegularExpression(pair.kebab))
    );
    const tagNames = unique(pascalNames.concat(kebabNames));
    const patterns = [
        `<[\\t ]*(?:${tagNames.join('|')})(?=[\\s/>])`
    ];

    if (includeScriptReferences) {
        patterns.push(`\\b(?:${pascalNames.join('|')})\\b`);
        patterns.push(`[\"'\u0060](?:${kebabNames.join('|')})[\"'\u0060]`);
    }

    return `(?:${patterns.join('|')})`;
}

function unique(values) {
    return Array.from(new Set(values));
}

function deactivate() {}

module.exports = {
    activate,
    deactivate
};
