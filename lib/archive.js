/**
 * Discord Channel Archive System
 *
 * Core Functions:
 * - archiveChannel: Main function for fetching and storing messages
 * - initializeDatabaseIfNeeded: Sets up SQLite database for a guild
 * - processNewArchiveFiles: Inserts archived messages into database
 */

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { open } = require('sqlite');
const {
    ensureDirectoryExists,
    saveJsonFile,
    downloadFile,
    delay
} = require('../utils/helper');
const { createLogger } = require('../utils/logger');
const { outputPath } = require('./paths');
const { DataStore } = require('./dataStore');

const log = createLogger('archive');

/**
 * The on-disk name of one attachment: its id, then its name.
 *
 * The id is what makes it unique. Files used to be saved by name alone, so
 * every later `image.png` in a channel overwrote the one before it.
 * `path.basename` keeps a name from ever addressing outside the folder.
 */
function attachmentFileName(attachment) {
    return `${attachment.id}_${path.basename(attachment.name)}`;
}

const MISMATCH_DIR = 'attachments-mismatch';

/**
 * Save one recorded attachment into `<channel>/attachments/`, checked against
 * its recorded size. Discord re-encodes some images, so what it serves can
 * differ from the size it recorded; those bytes go to
 * `<channel>/attachments-mismatch/` instead, kept but never as the attachment.
 * Resolves `'saved'` or `'mismatch'`; any other failure rejects.
 */
async function saveAttachment(url, channelFolder, attachment) {
    const name = attachmentFileName(attachment);
    try {
        await downloadFile(url, path.join(channelFolder, 'attachments', name), attachment.size);
        return 'saved';
    } catch (err) {
        if (!/^expected \d+ bytes/.test(err.message)) throw err;
        const dir = path.join(channelFolder, MISMATCH_DIR);
        fs.mkdirSync(dir, { recursive: true });
        const bytes = await downloadFile(url, path.join(dir, name));
        log.warn('saveAttachment', { attachmentId: attachment.id, expected: attachment.size, got: bytes, kept: MISMATCH_DIR });
        return 'mismatch';
    }
}

let store = null;
const archivedHooks = [];

/** Run `fn()` after every archive run that wrote batches (index.js: import them soon). */
function onArchived(fn) {
    archivedHooks.push(fn);
}

/**
 * Mirror a log.csv line into the data endpoint. Only onto a copy the import
 * already seeded from the local file: appending first would create a one-line
 * log.csv, and the import would then never seed the history. A failure is
 * logged, never thrown: the archive itself has already been saved.
 */
async function appendStoreLog(line) {
    if (!DataStore.configured()) return;
    store = store || DataStore.fromEnv();
    try {
        // Absent until the importer seeds it; null then, and the line waits in the local file.
        await store.appendOnce('log.csv', line);
    } catch (err) {
        log.warn('appendStoreLog', { error: err.message });
    }
}

async function getLastArchiveTime(guildId, channelId) {
    const dbPath = outputPath(guildId, 'archive.db');

    if (!fs.existsSync(dbPath)) {
        log.info('getLastArchiveTime', { channelId, guildId, lastArchiveTime: 'never (no database)' });
        return 0;
    }

    let db;
    try {
        db = await open({ filename: dbPath, driver: sqlite3.Database });
        const row = await db.get(
            'SELECT MAX(createdTimestamp) as maxTs FROM raw_archive WHERE channel_id = ? AND guild_id = ?',
            [channelId, guildId]
        );
        await db.close();

        const lastTime = row?.maxTs || 0;

        // Sanity check: reject future timestamps
        const now = Date.now();
        if (lastTime > now) {
            log.warn('getLastArchiveTime', {
                reason: 'Future timestamp detected',
                timestamp: new Date(lastTime).toISOString(),
                channelId
            });
            return 0;
        }

        log.info('getLastArchiveTime', {
            channelId,
            guildId,
            lastArchiveTime: lastTime > 0 ? new Date(lastTime).toISOString() : 'never'
        });
        return lastTime;
    } catch (err) {
        if (db) await db.close().catch(() => {});
        log.error('getLastArchiveTime', err, { channelId, guildId });
        return 0;
    }
}

async function updateReactionData(messages) {
    log.info('updateReactionData', { messageCount: messages.length });
    const messageMap = new Map();

    // Batch fetch messages in groups of 100
    for (let i = 0; i < messages.length; i += 100) {
        const batch = messages.slice(i, i + 100);
        const channel = batch[0]?.channel;
        if (!channel) {
            log.warn('updateReactionData', {
                batchStart: i,
                reason: 'null channel reference, skipping batch'
            });
            continue;
        }
        try {
            const fetchedMessages = await channel.messages.fetch({
                messages: batch.map(m => m.id)
            });
            fetchedMessages.forEach(msg => messageMap.set(msg.id, msg));
        } catch (error) {
            log.error('updateReactionData', error, {
                batchStart: i,
                batchEnd: i + 100
            });
        }
        await delay(1000); // Rate limit protection
    }

    // Update reaction data for each message
    let reactionsAdded = 0;
    for (const message of messages) {
        const fetchedMessage = messageMap.get(message.id);
        if (fetchedMessage && fetchedMessage.reactions.cache.size > 0) {
            const reactions = [];
            for (const reaction of fetchedMessage.reactions.cache.values()) {
                try {
                    const users = await reaction.users.fetch();
                    reactions.push({
                        emoji: {
                            name: reaction.emoji.name,
                            id: reaction.emoji.id || null,
                            animated: reaction.emoji.animated || false
                        },
                        count: reaction.count,
                        users: users.map(user => user.id)
                    });
                } catch (error) {
                    log.error('updateReactionData', error, { messageId: message.id });
                }
            }
            message.reactions = reactions;
            reactionsAdded++;
        }
    }

    log.success('updateReactionData', { messagesWithReactions: reactionsAdded });
}

const NEW_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS raw_archive (
        id TEXT PRIMARY KEY,
        createdTimestamp INTEGER,
        content TEXT,
        author_id TEXT,
        guild_id TEXT,
        channel_id TEXT,
        channel_name TEXT,
        archive_file TEXT,
        metadata TEXT,
        UNIQUE(id, guild_id)
    );
`;

async function migrateOldSchema(db) {
    log.info('migrateOldSchema', { status: 'starting migration' });
    await db.run('BEGIN TRANSACTION');
    try {
        await db.exec(`
            CREATE TABLE raw_archive_new (
                id TEXT PRIMARY KEY,
                createdTimestamp INTEGER,
                content TEXT,
                author_id TEXT,
                guild_id TEXT,
                channel_id TEXT,
                channel_name TEXT,
                archive_file TEXT,
                metadata TEXT,
                UNIQUE(id, guild_id)
            );
        `);

        const rows = await db.all('SELECT * FROM raw_archive');
        for (const row of rows) {
            const metadata = {};
            if (row.mentions && row.mentions !== '{}') {
                try { metadata.mentions = JSON.parse(row.mentions); } catch (e) { /* skip invalid */ }
            }
            if (row.reference && row.reference !== '{}') {
                try { metadata.reference = JSON.parse(row.reference); } catch (e) { /* skip invalid */ }
            }
            if (row.reactions && row.reactions !== '[]') {
                try { metadata.reactions = JSON.parse(row.reactions); } catch (e) { /* skip invalid */ }
            }
            if (row.embeds && row.embeds !== '{}') {
                try { metadata.embeds = JSON.parse(row.embeds); } catch (e) { /* skip invalid */ }
            }
            if (row.data && row.data !== '{}') {
                try {
                    const extra = JSON.parse(row.data);
                    Object.assign(metadata, extra);
                } catch (e) { /* skip invalid */ }
            }

            await db.run(
                `INSERT INTO raw_archive_new (id, createdTimestamp, content, author_id, guild_id, channel_id, channel_name, archive_file, metadata)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [row.id, row.createdTimestamp, row.content, row.author_id, row.guild_id,
                    row.channel_id, row.channel_name, row.archive_file,
                    Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null]
            );
        }

        await db.exec('DROP TABLE raw_archive');
        await db.exec('ALTER TABLE raw_archive_new RENAME TO raw_archive');
        await db.run('COMMIT');
        log.success('migrateOldSchema', { rowsMigrated: rows.length });
    } catch (error) {
        await db.run('ROLLBACK');
        log.error('migrateOldSchema', error);
        throw error;
    }
}

async function initSchemaMeta(db, version) {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS schema_meta (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    `);
    await db.run("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)", [version]);
    await db.run("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('last_updated', datetime('now'))");
}

async function initializeDatabaseIfNeeded(guildId) {
    const dbPath = outputPath(guildId, 'archive.db');
    ensureDirectoryExists(path.dirname(dbPath));

    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });

    const tableExists = await db.get(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='raw_archive'"
    );

    // Performance pragmas
    await db.run('PRAGMA journal_mode=WAL');
    await db.run('PRAGMA auto_vacuum=FULL');

    if (!tableExists) {
        log.info('initializeDatabase', { guildId, status: 'creating new database' });
        await db.exec(NEW_SCHEMA_SQL);
        await initSchemaMeta(db, '2');
        log.success('initializeDatabase', { guildId });
    } else {
        // Check if migration needed (old schema has 'mentions' column)
        const columns = await db.all('PRAGMA table_info(raw_archive)');
        const hasOldSchema = columns.some(c => c.name === 'mentions');

        if (hasOldSchema) {
            log.info('initializeDatabase', { guildId, status: 'migrating old schema' });
            await migrateOldSchema(db);
            await initSchemaMeta(db, '2');
        } else {
            log.info('initializeDatabase', { guildId, status: 'already up to date' });
            // Ensure schema_meta exists for older DBs that were created before versioning
            await initSchemaMeta(db, '2');
        }
    }

    await db.close();
}

async function archiveChannel(channel, options = { saveMessages: true, saveAttachments: true }) {
    const timestamp = Date.now();
    const lastArchiveTime = await getLastArchiveTime(channel.guild.id, channel.id);

    log.info('archiveChannel', {
        channelId: channel.id,
        channelName: channel.name,
        guildId: channel.guild.id,
        lastArchiveTime: lastArchiveTime > 0 ? new Date(lastArchiveTime).toISOString() : 'never'
    });

    // Setup folders
    const folderName = `${channel.name}_${channel.id}`;
    const baseFolderPath = outputPath(channel.guild.id, folderName);
    const attachmentsFolderPath = path.join(baseFolderPath, 'attachments');
    ensureDirectoryExists(baseFolderPath);
    if (options.saveAttachments) {
        ensureDirectoryExists(attachmentsFolderPath);
    }

    // Get all messages since last archive
    const allMessages = await fetchMessageBatch(channel, lastArchiveTime);
    if (allMessages.length === 0) {
        log.info('archiveChannel', {
            channelId: channel.id,
            channelName: channel.name,
            result: 'No new messages'
        });
        return null;
    }

    log.info('archiveChannel', {
        channelId: channel.id,
        messageCount: allMessages.length,
        phase: 'fetched messages'
    });

    // Handle attachments if enabled
    let attachmentsDownloaded = 0;
    let attachmentsMismatched = 0;
    let attachmentsFailed = 0;
    if (options.saveAttachments) {
        for (const message of allMessages) {
            if (message.attachments.size > 0) {
                for (const attachment of message.attachments.values()) {
                    try {
                        if (await saveAttachment(attachment.url, baseFolderPath, attachment) === 'saved') attachmentsDownloaded++;
                        else attachmentsMismatched++;
                    } catch (error) {
                        attachmentsFailed++;
                        log.error('archiveChannel', error, {
                            phase: 'download attachment',
                            messageId: message.id,
                            attachmentId: attachment.id,
                            attachmentName: attachment.name
                        });
                    }
                    await delay(1000); // Rate limit protection
                }
            }
        }
        if (attachmentsDownloaded > 0 || attachmentsMismatched > 0 || attachmentsFailed > 0) {
            log.info('archiveChannel', {
                phase: 'attachments',
                downloaded: attachmentsDownloaded,
                mismatched: attachmentsMismatched,
                failed: attachmentsFailed
            });
        }
    }

    // Update reactions (non-fatal — save the archive even if reactions fail)
    try {
        await updateReactionData(allMessages);
    } catch (err) {
        log.warn('archiveChannel', {
            channelId: channel.id,
            channelName: channel.name,
            phase: 'updateReactionData',
            error: err.message
        });
    }

    // Save to files
    const archivePath = path.join(baseFolderPath, `archive_${timestamp}.json`);
    const authorsPath = path.join(baseFolderPath, `authors_${timestamp}.json`);

    const scrubbedMessages = scrubMessages(allMessages);
    const authorsMap = createAuthorsMap(allMessages);

    saveJsonFile(archivePath, scrubbedMessages);
    saveJsonFile(authorsPath, authorsMap);

    // Log the archive step
    const logPath = outputPath('log.csv');
    if (!fs.existsSync(logPath)) {
        ensureDirectoryExists(path.dirname(logPath));
        fs.writeFileSync(logPath, 'Task,GuildId,ChannelID,Timestamp\n');
    }
    const logLine = `archive,${channel.guild.id},${channel.id},${timestamp}\n`;
    fs.appendFileSync(logPath, logLine);
    await appendStoreLog(logLine);
    for (const fn of archivedHooks) fn();

    // Insert into database
    const db = await open({
        filename: outputPath(channel.guild.id, 'archive.db'),
        driver: sqlite3.Database
    });
    await processNewArchiveFiles(db, channel.guild.id, baseFolderPath);
    await db.close();

    log.success('archiveChannel', {
        channelId: channel.id,
        channelName: channel.name,
        guildId: channel.guild.id,
        messageCount: allMessages.length,
        attachmentsDownloaded,
        archivePath
    });

    return archivePath;
}

async function fetchMessageBatch(channel, lastArchiveTime) {
    log.debug('fetchMessageBatch', {
        channelId: channel.id,
        after: lastArchiveTime > 0 ? new Date(lastArchiveTime).toISOString() : 'beginning'
    });

    const allMessages = [];
    let lastId = null;
    let keepFetching = true;
    let batchCount = 0;

    while (keepFetching) {
        const options = { limit: 100 };
        if (lastId) {
            options.before = lastId;
        }

        let messages;
        try {
            messages = await channel.messages.fetch(options);
        } catch (fetchErr) {
            // discord.js can crash constructing Poll/other objects from API data
            // (e.g., expired polls with null fields). Skip this batch and continue.
            log.error('fetchMessageBatch', fetchErr, {
                channelId: channel.id,
                channelName: channel.name,
                batch: batchCount,
                lastId,
                reason: 'fetch failed, skipping batch'
            });
            // If we have a lastId, try to continue past the problematic batch
            if (lastId) {
                batchCount++;
                await delay(1000);
                continue;
            }
            break;
        }
        batchCount++;

        if (messages.size === 0) {
            break;
        }

        for (const message of messages.values()) {
            // Convert both timestamps to milliseconds for comparison
            if (message.createdTimestamp > lastArchiveTime) {
                allMessages.push(message);
            } else {
                keepFetching = false;
                break;
            }
        }

        lastId = messages.last()?.id;
        await delay(1000); // Rate limit protection
    }

    log.info('fetchMessageBatch', {
        channelId: channel.id,
        messageCount: allMessages.length,
        batchesFetched: batchCount
    });

    return allMessages;
}

function scrubMessages(messages) {
    return messages.map(msg => {
        const scrubbed = {
            id: msg.id,
            createdTimestamp: msg.createdTimestamp,
            content: msg.content
        };

        const metadata = {};

        // Reactions (already processed by updateReactionData into a flat array)
        if (msg.reactions && Array.isArray(msg.reactions) && msg.reactions.length > 0) {
            metadata.reactions = msg.reactions.map(reaction => {
                const emoji = typeof reaction.emoji === 'string'
                    ? { name: reaction.emoji, id: null, animated: false }
                    : {
                        name: reaction.emoji?.name || reaction.emoji,
                        id: reaction.emoji?.id || null,
                        animated: reaction.emoji?.animated || false
                    };
                return { emoji, count: reaction.count, users: reaction.users || [] };
            });
        }

        // Reply reference
        if (msg.reference) {
            metadata.reference = {
                messageId: msg.reference.messageId,
                channelId: msg.reference.channelId,
                guildId: msg.reference.guildId
            };
        }

        // Attachments metadata
        if (msg.attachments) {
            const attachments = msg.attachments instanceof Map
                ? Array.from(msg.attachments.values())
                : (Array.isArray(msg.attachments) ? msg.attachments : []);
            if (attachments.length > 0) {
                metadata.attachments = attachments.map(a => ({
                    id: a.id,
                    name: a.name,
                    url: a.url,
                    size: a.size,
                    contentType: a.contentType || null
                }));
            }
        }

        // Embeds
        if (msg.embeds) {
            const embeds = Array.isArray(msg.embeds) ? msg.embeds : [];
            if (embeds.length > 0) {
                metadata.embeds = embeds.map(e => e.data || e.toJSON?.() || e);
            }
        }

        // Mentions
        if (msg.mentions) {
            if (msg.mentions.users || msg.mentions.roles || msg.mentions.everyone !== undefined) {
                const mentionData = {};
                if (msg.mentions.users?.size > 0) {
                    mentionData.users = Array.from(msg.mentions.users.values()).map(u => ({ id: u.id, username: u.username }));
                } else if (Array.isArray(msg.mentions.users) && msg.mentions.users.length > 0) {
                    mentionData.users = msg.mentions.users;
                }
                if (msg.mentions.everyone) mentionData.everyone = true;
                if (msg.mentions.repliedUser) {
                    mentionData.repliedUser = {
                        id: msg.mentions.repliedUser.id,
                        username: msg.mentions.repliedUser.username,
                        globalName: msg.mentions.repliedUser.globalName
                    };
                }
                if (Object.keys(mentionData).length > 0) {
                    metadata.mentions = mentionData;
                }
            } else if (typeof msg.mentions === 'object' && Object.keys(msg.mentions).length > 0) {
                metadata.mentions = msg.mentions;
            }
        }

        // Message type (0 = DEFAULT — skip default)
        if (msg.type && msg.type !== 0) {
            metadata.type = msg.type;
        }

        // Edited timestamp
        if (msg.editedTimestamp) {
            metadata.editedTimestamp = msg.editedTimestamp;
        }

        // Flags (bitfield)
        if (msg.flags) {
            const bitfield = typeof msg.flags === 'object' ? msg.flags.bitfield : msg.flags;
            if (bitfield && bitfield !== 0) {
                metadata.flags = bitfield;
            }
        }

        // Pinned
        if (msg.pinned) {
            metadata.pinned = true;
        }

        // System message
        if (msg.system) {
            metadata.system = true;
        }

        // Webhook/application data
        if (msg.webhookId) metadata.webhookId = msg.webhookId;
        if (msg.applicationId) metadata.applicationId = msg.applicationId;

        // Interaction metadata
        if (msg.interaction) {
            metadata.interaction = {
                id: msg.interaction.id,
                type: msg.interaction.type,
                commandName: msg.interaction.commandName
            };
        }
        if (msg.interactionMetadata) {
            metadata.interactionMetadata = msg.interactionMetadata;
        }

        // Position (thread ordering)
        if (msg.position !== undefined && msg.position !== null && msg.position !== 0) {
            metadata.position = msg.position;
        }

        // Nonce
        if (msg.nonce) {
            metadata.nonce = msg.nonce;
        }

        // Only add metadata if there's something in it
        if (Object.keys(metadata).length > 0) {
            scrubbed.metadata = metadata;
        }

        return scrubbed;
    });
}

function createAuthorsMap(messages) {
    const authorsMap = {};

    messages.forEach(msg => {
        if (!authorsMap[msg.author.id]) {
            authorsMap[msg.author.id] = {
                id: msg.author.id,
                username: msg.author.username,
                globalName: msg.author.globalName,
                msgIds: []
            };
        }
        authorsMap[msg.author.id].msgIds.push(msg.id);
    });

    return authorsMap;
}

function parseChannelFolder(channelPath) {
    const folderName = path.basename(channelPath);
    // Channel ID is always the last underscore-separated segment (it's a snowflake)
    const channelId = folderName.split('_').pop();
    const channelName = folderName.split('_').slice(0, -1).join('_');
    return { channelId, channelName };
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

function validateRow(msg, authorId) {
    const errors = [];

    // Presence + type
    if (!msg.id || typeof msg.id !== 'string') {
        errors.push('missing or invalid id');
    } else if (!SNOWFLAKE_RE.test(msg.id)) {
        errors.push('id is not a snowflake: ' + msg.id);
    }

    if (!msg.createdTimestamp || typeof msg.createdTimestamp !== 'number') {
        errors.push('missing or invalid createdTimestamp');
    } else {
        if (!Number.isInteger(msg.createdTimestamp)) {
            errors.push('createdTimestamp is float');
        }
        if (msg.createdTimestamp < 1420070400000) {
            errors.push('createdTimestamp before Discord epoch');
        }
        if (msg.createdTimestamp > 1893456000000) {
            errors.push('createdTimestamp after 2030');
        }
    }

    if (authorId && !SNOWFLAKE_RE.test(authorId)) {
        errors.push('author_id is not a snowflake: ' + authorId);
    }

    return errors;
}

function buildMetadata(msg) {
    if (msg.metadata) return msg.metadata;

    const coreKeys = new Set(['id', 'createdTimestamp', 'content']);
    const metadata = {};
    for (const [key, value] of Object.entries(msg)) {
        if (!coreKeys.has(key) && value !== undefined && value !== null) {
            metadata[key] = value;
        }
    }
    return metadata;
}

/**
 * Insert a channel folder's batches into the guild's archive.db. `only`, when
 * given, names the `archive_<ms>.json` files to take; otherwise every batch in
 * the folder is (re-)inserted, which on a large channel takes seconds.
 */
async function processNewArchiveFiles(db, guildId, channelPath, { only } = {}) {
    const { channelId, channelName } = parseChannelFolder(channelPath);

    try {
        const wanted = only ? new Set(only) : null;
        const archiveFiles = fs.readdirSync(channelPath)
            .filter(file => file.startsWith('archive_') && file.endsWith('.json'))
            .filter(file => !wanted || wanted.has(file));

        if (archiveFiles.length === 0) {
            log.info('processNewArchiveFiles', { guildId, channelId, result: 'No archive files' });
            return { inserted: 0, skipped: 0, invalid: 0 };
        }

        log.info('processNewArchiveFiles', { guildId, channelId, fileCount: archiveFiles.length });
        await db.run('BEGIN TRANSACTION');

        let totalMessages = 0;
        let skippedNoAuthor = 0;
        let invalidMessages = 0;

        for (const archiveFile of archiveFiles) {
            const authorsFile = archiveFile.replace('archive_', 'authors_');
            const archivePath = path.join(channelPath, archiveFile);
            const authorsPath = path.join(channelPath, authorsFile);

            if (!fs.existsSync(archivePath) || !fs.existsSync(authorsPath)) {
                log.warn('processNewArchiveFiles', {
                    file: archiveFile,
                    reason: 'Missing authors file'
                });
                continue;
            }

            let archiveData, authorsData;
            try {
                archiveData = JSON.parse(fs.readFileSync(archivePath, 'utf-8'));
                authorsData = JSON.parse(fs.readFileSync(authorsPath, 'utf-8'));
            } catch (parseErr) {
                log.error('processNewArchiveFiles', parseErr, {
                    file: archiveFile,
                    reason: 'JSON parse error'
                });
                continue;
            }

            if (!Array.isArray(archiveData)) {
                log.warn('processNewArchiveFiles', {
                    file: archiveFile,
                    reason: 'Archive data is not an array'
                });
                continue;
            }

            // Build reverse lookup: msgId -> author (much faster than .find() per message)
            const msgToAuthor = new Map();
            for (const author of Object.values(authorsData)) {
                if (author.msgIds) {
                    for (const mid of author.msgIds) {
                        msgToAuthor.set(mid, author);
                    }
                }
            }

            for (const msg of archiveData) {
                // Validate required fields
                const author = msgToAuthor.get(msg.id);
                const errors = validateRow(msg, author ? author.id : null);
                if (errors.length > 0) {
                    invalidMessages++;
                    log.warn('processNewArchiveFiles', {
                        msgId: msg.id || 'unknown',
                        file: archiveFile,
                        reason: 'validation failed',
                        errors
                    });
                    continue;
                }

                if (!author) {
                    skippedNoAuthor++;
                    continue;
                }

                const metadata = buildMetadata(msg);
                const metadataStr = Object.keys(metadata).length > 0
                    ? JSON.stringify(metadata)
                    : null;

                await db.run(
                    `INSERT OR REPLACE INTO raw_archive
                     (id, createdTimestamp, content, author_id, guild_id, channel_id, channel_name, archive_file, metadata)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        msg.id,
                        msg.createdTimestamp,
                        msg.content,
                        author.id,
                        guildId,
                        channelId,
                        channelName,
                        archiveFile,
                        metadataStr
                    ]
                );
                totalMessages++;
            }
        }

        await db.run('COMMIT');

        const result = { inserted: totalMessages, skipped: skippedNoAuthor, invalid: invalidMessages };
        log.success('processNewArchiveFiles', {
            guildId,
            channelId,
            filesProcessed: archiveFiles.length,
            ...result
        });
        return result;
    } catch (error) {
        await db.run('ROLLBACK');
        log.error('processNewArchiveFiles', error, { guildId, channelId });
        throw error;
    }
}

// ============ Scheduled Action Handlers ============

async function ingestOrphanedFiles(guildId) {
    const guildDir = outputPath(guildId);
    if (!fs.existsSync(guildDir)) return;

    const dbPath = path.join(guildDir, 'archive.db');
    let db;
    try {
        db = await open({ filename: dbPath, driver: sqlite3.Database });

        const entries = fs.readdirSync(guildDir, { withFileTypes: true });
        let ingested = 0;

        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const channelPath = path.join(guildDir, entry.name);
            const { channelId } = parseChannelFolder(channelPath);
            if (!SNOWFLAKE_RE.test(channelId)) continue;

            const archiveFiles = fs.readdirSync(channelPath)
                .filter(f => f.startsWith('archive_') && f.endsWith('.json'));
            if (archiveFiles.length === 0) continue;

            const result = await processNewArchiveFiles(db, guildId, channelPath);
            if (result.inserted > 0) {
                ingested += result.inserted;
            }
        }

        await db.close();
        if (ingested > 0) {
            log.info('ingestOrphanedFiles', { guildId, ingested });
        }
    } catch (err) {
        if (db) await db.close().catch(() => {});
        log.error('ingestOrphanedFiles', err, { guildId });
    }
}

/**
 * Insert just these batches into the guild's archive.db: `files` maps a
 * channel folder name to the `archive_<ms>.json` files in it. The takeover
 * reconcile's ingest (lib/reconcile.js): it fetched a handful of records, and
 * re-reading every batch of the guild instead cost 90 s (issue #41).
 * Rejects on failure, unlike ingestOrphanedFiles.
 */
async function ingestArchiveFiles(guildId, files) {
    const guildDir = outputPath(guildId);
    const db = await open({ filename: path.join(guildDir, 'archive.db'), driver: sqlite3.Database });
    try {
        let count = 0;
        let inserted = 0;
        for (const [folder, names] of files) {
            const result = await processNewArchiveFiles(db, guildId, path.join(guildDir, folder), { only: names });
            count += names.length;
            inserted += result.inserted;
        }
        log.info('ingestArchiveFiles', { guildId, folders: files.size, files: count, inserted });
        return { inserted };
    } finally {
        await db.close();
    }
}

async function executeAction(action, channel) {
    if (action === 'archive_server') {
        // Retired: every guild is archived by the weekly sweep
        // (lib/archiveSweep.js), so a reminder still carrying this action
        // must not start a second, overlapping run.
        log.warn('executeAction', { reason: 'archive_server is retired; the weekly sweep archives this guild', guildId: channel.guild.id });
    } else if (action === 'archive_channel') {
        await archiveSingleChannel(channel);
    } else {
        log.warn('executeAction', { reason: 'Unknown archive action', action });
    }
}

async function fetchForumThreads(guild) {
    const forumChannels = guild.channels.cache.filter(ch => ch.type === 15);
    const results = [];

    for (const [, forum] of forumChannels) {
        const threads = [];

        try {
            const active = await forum.threads.fetchActive();
            for (const [, thread] of active.threads) {
                threads.push(thread);
            }
        } catch (err) {
            log.error('fetchForumThreads', err, { forumId: forum.id, forumName: forum.name, phase: 'fetchActive' });
        }

        try {
            let hasMore = true;
            let before;
            while (hasMore) {
                const archived = await forum.threads.fetchArchived({ before, limit: 100 });
                for (const [, thread] of archived.threads) {
                    threads.push(thread);
                }
                hasMore = archived.hasMore;
                if (hasMore && archived.threads.size > 0) {
                    before = archived.threads.last()?.archivedAt;
                }
                await delay(1000);
            }
        } catch (err) {
            log.error('fetchForumThreads', err, { forumId: forum.id, forumName: forum.name, phase: 'fetchArchived' });
        }

        if (threads.length > 0) {
            results.push({ forum, threads });
        }
    }

    return results;
}

function classifyArchiveError(err) {
    const code = err.code;
    if (code === 50001) return 'missing access';
    if (code === 50013) return 'missing permissions';
    if (code === 10003) return 'unknown channel';
    if (code === 10008) return 'unknown message';
    if (code === 429 || err.httpStatus === 429) return 'rate limited';
    return 'error';
}

/**
 * A status channel's progress poster. Null posts nothing: archiveChannel logs
 * every channel anyway, and a guild that never asked for status messages
 * (hadoku.me and Cardtable are public) must not start getting them. A post that
 * fails (channel deleted, access removed) is logged and ends the posting, never
 * the archive.
 */
function statusPoster(statusChannel, guildId) {
    let channel = statusChannel;
    return async (text) => {
        if (!channel) return;
        try {
            await channel.send(text);
        } catch (err) {
            log.warn('archiveStatus', { guildId, channelId: channel.id, reason: `status post failed, posting stopped: ${err.message}` });
            channel = null;
        }
    };
}

/**
 * Archive every text channel and forum post in a guild, incrementally.
 * @param {Guild} guild
 * @param {TextChannel|null} statusChannel - where progress goes; null = log only
 * @param {object} [options] - saveMessages, saveAttachments (both default true);
 *   summaryOnly posts just the closing summary line, not the start or per-channel lines
 * @returns {Promise<{total: number, archived: number, skipped: number, errors: number}>}
 */
async function archiveServer(guild, statusChannel, options = {}) {
    const { summaryOnly = false, ...channelOptions } = { saveMessages: true, saveAttachments: true, ...options };
    options = channelOptions;
    const summary = statusPoster(statusChannel, guild.id);
    const say = summaryOnly ? async () => {} : summary;
    await initializeDatabaseIfNeeded(guild.id);

    // Sweep: ingest any orphaned JSON files from previous interrupted runs
    await ingestOrphanedFiles(guild.id);

    const textChannels = guild.channels.cache.filter(ch => ch.type === 0);
    const forumData = await fetchForumThreads(guild);
    const forumPostCount = forumData.reduce((sum, f) => sum + f.threads.length, 0);

    const total = textChannels.size + forumPostCount;
    let processed = 0;
    let archived = 0;
    let skipped = 0;
    let errors = 0;

    const parts = [`${textChannels.size} text channel(s)`];
    if (forumPostCount > 0) {
        parts.push(`${forumPostCount} forum post(s) across ${forumData.length} forum(s)`);
    }
    await say(`Starting server archive — ${parts.join(', ')} to process.`);

    const archiveOne = async (target, label, ids) => {
        try {
            const result = await archiveChannel(target, options);
            processed++;
            if (result) {
                archived++;
                await say(`[${processed}/${total}] ${label} — archived`);
            } else {
                skipped++;
            }
        } catch (err) {
            processed++;
            errors++;
            const reason = classifyArchiveError(err);
            log.error('archiveServer', err, { guildId: guild.id, ...ids, reason });
            await say(`[${processed}/${total}] ${label} — ${reason}: ${err.message}`);
        }
    };

    for (const [, ch] of textChannels) {
        await archiveOne(ch, `#${ch.name}`, { channelId: ch.id, channelName: ch.name });
    }
    for (const { forum, threads } of forumData) {
        for (const thread of threads) {
            await archiveOne(thread, `${forum.name} > ${thread.name}`, { forumId: forum.id, threadId: thread.id, threadName: thread.name });
        }
    }

    await summary(
        `Archive complete: ${archived} archived, ${skipped} skipped (no new messages), ${errors} error(s) — ${total} channels total.`
    );
    return { total, archived, skipped, errors };
}

async function archiveSingleChannel(channel) {
    await initializeDatabaseIfNeeded(channel.guild.id);
    await archiveChannel(channel, { saveMessages: true, saveAttachments: true });
}

module.exports = {
    initializeDatabaseIfNeeded,
    archiveChannel,
    archiveServer,
    archiveSingleChannel,
    appendStoreLog,
    onArchived,
    updateReactionData,
    processNewArchiveFiles,
    ingestOrphanedFiles,
    ingestArchiveFiles,
    migrateOldSchema,
    executeAction,
    fetchForumThreads,
    // Pure functions exported for testing
    attachmentFileName,
    saveAttachment,
    MISMATCH_DIR,
    scrubMessages,
    createAuthorsMap,
    getLastArchiveTime,
    parseChannelFolder,
    validateRow,
    buildMetadata,
};
