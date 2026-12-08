// First, so module-level paths read at require time (lib/paths.js) see .env.
// Local development only: in production the PM2 wrapper injects every setting
// from the vault (HADOKU_DATA_URL among them), and a node-local .env must not
// fill in anything the wrapper left out — a standby on another node would not
// have it (hadoku-fleet-manager docs/service-state.md, item 8).
if (!process.env.HADOKU_DATA_URL) require('dotenv').config();
const { Client, SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { createCommandsList, standardCommandsList } = require('./commands');
const permissions = require('./lib/permissions');
const scheduler = require('./lib/scheduler');
const { startWebhookServer } = require('./lib/webhookServer');
const meetingSpaceReaper = require('./lib/meetingSpaceReaper');
const cardtableMembers = require('./lib/cardtableMembers');
const botAlerts = require('./lib/botAlerts');
const gate = require('./lib/gate');
const { inviteUrl, permissionBits } = require('./lib/botPermissions');
const { createLogger } = require('./utils/logger');
const { clientOptions } = require('./utils/clientOptions');
const { assertOutputRoot } = require('./lib/paths');
const { DataStore } = require('./lib/dataStore');
const archiveImport = require('./lib/archiveImport');
const archiveRepair = require('./lib/archiveRepair');
const archiveSweep = require('./lib/archiveSweep');
const stateSync = require('./lib/stateSync');
const { restoreFromStore } = require('./lib/storeRestore');
const archive = require('./lib/archive');
const { Central, centralMode, bootCentral, handleLeaseLost } = require('./lib/central');
const { reconcileState } = require('./lib/reconcile');
const archiveCatchUp = require('./lib/archiveCatchUp');
const { retryUntil } = require('./lib/retry');

const log = createLogger('bot');

// Define command categories
const COMMAND_CATEGORIES = {
    DEFAULT: 'default',
    ADMIN: 'admin',
    TASK: 'task'
};

// Map commands to categories
const commandCategories = {
    // Default commands (visible to everyone)
    color: COMMAND_CATEGORIES.DEFAULT,
    colorshow: COMMAND_CATEGORIES.DEFAULT,
    
    // Admin-only commands
    archiveserver: COMMAND_CATEGORIES.ADMIN,
    archivechannel: COMMAND_CATEGORIES.ADMIN,
    archiverepair: COMMAND_CATEGORIES.ADMIN,
    init: COMMAND_CATEGORIES.ADMIN,
    setup: COMMAND_CATEGORIES.ADMIN,
    gate: COMMAND_CATEGORIES.ADMIN,
    test: COMMAND_CATEGORIES.ADMIN,
    assign: COMMAND_CATEGORIES.ADMIN,
    permissions: COMMAND_CATEGORIES.ADMIN,
    
    // Task system commands
    done: COMMAND_CATEGORIES.TASK,
    history: COMMAND_CATEGORIES.TASK,
    tag: COMMAND_CATEGORIES.TASK,
    take: COMMAND_CATEGORIES.TASK,
    task: COMMAND_CATEGORIES.TASK,
    delete: COMMAND_CATEGORIES.TASK,
    add: COMMAND_CATEGORIES.TASK,
    remove: COMMAND_CATEGORIES.TASK,
    show: COMMAND_CATEGORIES.TASK
};

const client = new Client(clientOptions);
botAlerts.init(client);

// Central mode (lib/central.js): the store is the truth, one lease fences the
// writer, and a standby waits without logging in. Null: on-node, as before.
let central = null;
try {
    if (centralMode()) {
        central = new Central({ ds: DataStore.fromEnv() });
        DataStore.setProcessFence(central.fence());
    }
} catch (err) {
    log.error('central_mode', err);
    process.exit(1);
}

/**
 * Helper function to add options to a slash command based on option type
 * @param {Object} command - SlashCommandBuilder object
 * @param {Array} options - Array of option objects
 * @returns {Object} The command with options added
 */
function addOptionsToCommand(command, options) {
    if (!options) return command;
    
    options.forEach(opt => {
        if (opt.type === 5) { // BOOLEAN
            command.addBooleanOption(option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false)
            );
        } else if (opt.type === 3) { // STRING
            const stringOption = option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false);
                    
            // Check for choices
            if (opt.choices && Array.isArray(opt.choices)) {
                command.addStringOption(option => {
                    const o = stringOption(option);
                    opt.choices.forEach(choice => {
                        o.addChoices({ name: choice.name, value: choice.value });
                    });
                    return o;
                });
            } else {
                command.addStringOption(stringOption);
            }
        } else if (opt.type === 4) { // INTEGER
            command.addIntegerOption(option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false)
            );
        } else if (opt.type === 6) { // USER
            command.addUserOption(option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false)
            );
        } else if (opt.type === 8) { // ROLE
            command.addRoleOption(option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false)
            );
        } else if (opt.type === 7) { // CHANNEL
            command.addChannelOption(option => {
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false);
                if (opt.channel_types && Array.isArray(opt.channel_types)) {
                    option.addChannelTypes(...opt.channel_types);
                }
                return option;
            });
        } else if (opt.type === 11) { // ATTACHMENT
            command.addAttachmentOption(option =>
                option.setName(opt.name)
                    .setDescription(opt.description)
                    .setRequired(opt.required || false)
            );
        }
    });
    
    return command;
}

/**
 * Checks if a user should see a command
 * @param {string} userId - User ID to check
 * @param {string} guildId - Guild ID to check in
 * @param {string} commandName - Command name
 * @returns {boolean} Whether the user should see the command
 */
function shouldUserSeeCommand(userId, guildId, commandName) {
    // Get command category
    const category = commandCategories[commandName];
    
    // Default commands are visible to everyone
    if (category === COMMAND_CATEGORIES.DEFAULT) {
        return true;
    }
    
    // Admin commands are only visible to admins
    if (category === COMMAND_CATEGORIES.ADMIN) {
        return permissions.isAdmin(userId, guildId);
    }
    
    // Task commands are only visible to users with task access
    if (category === COMMAND_CATEGORIES.TASK) {
        return permissions.hasTaskAccess(userId, guildId);
    }
    
    // Unknown category, default to visible
    return true;
}

/**
 * Gets the role ID for a permission type in a guild
 * @param {Object} guild - The Discord.js guild object
 * @param {string} permissionType - The permission type ('admin' or 'task')
 * @returns {string|null} - The role ID or null if not found
 */
async function getRoleForPermission(guild, permissionType) {
    try {
        // Try to find the role
        const roleName = permissionType === 'admin' ? 'admin' : 'task';
        let role = guild.roles.cache.find(r => 
            r.name.toLowerCase() === roleName.toLowerCase());
            
        return role ? role.id : null;
    } catch (error) {
        log.error('getRoleForPermission', error, { permissionType });
        return null;
    }
}

client.once('clientReady', async () => {
    log.success('ready', { guilds: client.guilds.cache.size });

    // Every guild is archived weekly (lib/archiveSweep.js). The old per-guild
    // archive_server reminders are retired first, before the scheduler can
    // fire one, so no guild is archived twice.
    try {
        archiveSweep.retireArchiveReminders([...client.guilds.cache.keys()]);
    } catch (err) {
        log.error('retire_archive_reminders', err);
    }
    archiveSweep.startArchiveSweep(client);

    // Initialize scheduler for reminders and events
    scheduler.initializeScheduler(client);

    // Copy the archive into dataplatform's data endpoint (lib/archiveImport.js),
    // and keep the store's copy of the bot's state current (lib/stateSync.js).
    // In central mode both stores carry the lease fence (DataStore.fromEnv).
    if (DataStore.configured()) {
        archiveImport.startImporter(DataStore.fromEnv());
        stateSync.startStateSync(DataStore.fromEnv(), central
            ? { central: true, onCommitted: () => central.committed() }
            : {});
    }
    if (central) {
        central.serving();
        log.success('serving', central.status());
        // The archive records the store gained while this node did not hold
        // the lease, fetched now rather than before login (issue #42).
        archiveCatchUp.startArchiveCatchUp({
            ds: DataStore.fromEnv(),
            enqueue: archiveSweep.enqueue,
            ingest: ingestFetched,
            onStatus: (s) => { central.archiveCatchUp = s; },
        });
    }

    // Global commands (visible to everyone)
    const globalCommands = Object.entries(standardCommandsList)
        .filter(([name]) => commandCategories[name] === COMMAND_CATEGORIES.DEFAULT)
        .map(([name, cmd]) => {
            const command = new SlashCommandBuilder()
                .setName(name)
                .setDescription(cmd.description);
            return addOptionsToCommand(command, cmd.options).toJSON();
        });

    await client.application.commands.set(globalCommands);
    log.info('registerCommands', { type: 'global', count: globalCommands.length });

    // Register guild-specific commands for each guild
    for (const guild of client.guilds.cache.values()) {
        await registerGuildCommands(client, guild);
    }

    log.success('initialize', { message: 'All commands registered' });

    // Start the inbound webhook server for cross-service calls (rally-api,
    // cardtable, prefs-api → ArchiveBot → Discord). Skipped, with a warning,
    // when no caller's secret is set. In central mode it has been listening
    // since boot, answering 503 until now.
    if (!central) global.__webhookServer = startWebhookServer({ discordClient: client });

    // Seed the invite-use cache. The invite→role binding works by DIFFING use
    // counts across a join, so with no prior snapshot the first guest of every
    // boot would be unattributable and land roleless in a guild they cannot
    // see. Best-effort per guild: one guild missing MANAGE_GUILD must not stop
    // the others being cached.
    for (const guild of client.guilds.cache.values()) {
        await meetingSpaceReaper.cacheGuildInvites(guild);
    }

    // Every guild against the canonical permission list (lib/botPermissions.js).
    // A shortfall is logged everywhere and posted where alerts are wanted.
    log.info('inviteUrl', {
        permissions: permissionBits().toString(),
        url: inviteUrl(process.env.CLIENT_ID || client.application?.id || client.user?.id),
    });
    for (const guild of client.guilds.cache.values()) {
        await botAlerts.checkGuildPermissions(guild, { trigger: 'ready' });
    }
});

// A guild the bot is invited into while running. Commands are otherwise only
// registered on ready, so a new guild would have no /setup until the next
// restart, and its invites would be uncached, so the first join through any of
// them would be unattributable. Its whole history is archived now rather than
// at the next weekly sweep.
client.on('guildCreate', async guild => {
    log.info('guildCreate', { guildId: guild.id, guildName: guild.name });
    await registerGuildCommands(client, guild);
    await meetingSpaceReaper.cacheGuildInvites(guild);
    archiveSweep.onGuildJoined(guild);
    await botAlerts.checkGuildPermissions(guild, { trigger: 'guildCreate' });
});

// A change to the bot's permissions: one of its roles (its managed role
// included, which a re-authorise rewrites) or @everyone edited, or a role given
// to or taken from the bot. Both events already carry the updated cache, so the
// check reads the new permissions. checkGuildPermissions never rejects.
client.on('roleUpdate', (oldRole, newRole) => {
    if (oldRole.permissions.bitfield === newRole.permissions.bitfield) return;
    const me = newRole.guild.members.me;
    if (!me || (newRole.id !== newRole.guild.id && !me.roles.cache.has(newRole.id))) return;
    botAlerts.checkGuildPermissions(newRole.guild, { trigger: 'roleUpdate' });
});

client.on('guildMemberUpdate', (oldMember, newMember) => {
    if (newMember.id !== client.user?.id) return;
    botAlerts.checkGuildPermissions(newMember.guild, { trigger: 'memberUpdate' });
});

// Meeting-space invite binding. Discord invites cannot carry a role, so the
// only way to know which invite a member used is to diff invite use counts on
// join. handleMemberAdd refuses to guess when the signal is ambiguous — an
// unattributed join leaves the member roleless, which is far better than
// dropping a stranger into someone else's private space.
client.on('guildMemberAdd', async member => {
    try {
        const attribution = await meetingSpaceReaper.attributeJoin(member);
        await meetingSpaceReaper.handleMemberAdd(member, attribution);
        // Which invite, for the honeypot's notice (lib/gate.js).
        gate.recordJoin(member, attribution);
    } catch (err) {
        log.error('guildMemberAdd', err, { guildId: member.guild?.id });
    }
    // Someone who linked their hadoku account before joining the cardtable guild.
    try {
        await cardtableMembers.handleLinkedJoin(member);
    } catch (err) {
        log.error('guildMemberAdd_linked', err, { guildId: member.guild?.id });
    }
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isCommand()) return;

    const { commandName } = interaction;
    const adminCommandsList = createCommandsList();

    // Check if it's an admin command
    if (adminCommandsList[commandName]) {
        // Check for admin permission from our system and roles
        const hasAdminPerms = await permissions.hasAdminAccess(
            interaction.user.id, 
            interaction.guild
        );
        
        if (!hasAdminPerms) {
            await interaction.reply({
                content: "You don't have permission to use this command.",
                flags: MessageFlags.Ephemeral
            });
            return;
        }
        
        await adminCommandsList[commandName].execute(interaction);
        return;
    }

    // Check if it's a task system command
    if (commandCategories[commandName] === COMMAND_CATEGORIES.TASK) {
        // Check for task permission from both our system and roles
        const hasTaskPerms = await permissions.checkTaskAccessWithRoles(
            interaction.user.id, 
            interaction.guild
        );
        
        if (!hasTaskPerms) {
            await interaction.reply({
                content: "You don't have access to the task system. Please ask an admin for access.",
                flags: MessageFlags.Ephemeral
            });
            return;
        }
    }

    // Standard command execution
    if (standardCommandsList[commandName]) {
        await standardCommandsList[commandName].execute(interaction);
        return;
    }

    // Fallback for unknown commands
    await interaction.reply({
        content: "Command not found.",
        flags: MessageFlags.Ephemeral
    });
});

// An invite made since the last snapshot is attributable from its first use.
client.on('inviteCreate', invite => meetingSpaceReaper.noteInviteCreated(invite));

client.on('guildMemberRemove', member => {
    try {
        gate.forgetJoin(member);
    } catch (err) {
        log.error('guildMemberRemove', err, { guildId: member.guild?.id });
    }
});

// The verify message: a reaction gives its role (lib/gate.js).
client.on('messageReactionAdd', async (reaction, user) => {
    try {
        await gate.handleVerifyReaction(reaction, user);
    } catch (err) {
        log.error('messageReactionAdd', err, { messageId: reaction.message?.id });
    }
});

// Message listener for reply-based reminders ("remind me in 3h")
client.on('messageCreate', async message => {
    // Ignore bot messages and DMs
    if (message.author.bot || !message.guild) return;

    // The honeypot: a post there kicks its author, and is nothing else.
    try {
        if (await gate.handleHoneypotMessage(message)) return;
    } catch (error) {
        log.error('honeypot', error, { guildId: message.guild.id });
    }

    // Check if it's a "remind me" message
    try {
        await scheduler.handleMessageReminder(message);
    } catch (error) {
        log.error('messageCreate', error, { type: 'reminder handler' });
    }
});

// Scheduled event listeners - sync Discord UI edits to our scheduler
client.on('guildScheduledEventUpdate', async (oldEvent, newEvent) => {
    try {
        await scheduler.handleScheduledEventUpdate(oldEvent, newEvent);
    } catch (error) {
        log.error('guildScheduledEventUpdate', error, { eventId: newEvent?.id });
    }
});

client.on('guildScheduledEventDelete', async (event) => {
    try {
        await scheduler.handleScheduledEventDelete(event);
    } catch (error) {
        log.error('guildScheduledEventDelete', error, { eventId: event?.id });
    }
});

// Register commands for a specific guild
async function registerGuildCommands(client, guild) {
    // Get role IDs for this guild
    const { adminRoleId, taskRoleId } = permissions.loadRoleIds(guild);
    log.info('registerGuildCommands', {
        guildId: guild.id,
        guildName: guild.name,
        adminRole: adminRoleId ? 'found' : 'not found',
        taskRole: taskRoleId ? 'found' : 'not found'
    });

    const adminCommandsList = createCommandsList();

    try {
        // Admin commands - visible to those with admin role
        const adminCmds = Object.entries(adminCommandsList)
            .map(([name, cmd]) => {
                const command = new SlashCommandBuilder()
                    .setName(name)
                    .setDescription(cmd.description);
                    
                // Set appropriate permissions based on what we found
                if (adminRoleId) {
                    // If we found an admin role, administrators or specific role can use
                    // Use "0" to restrict to no one by default
                    command.setDefaultMemberPermissions('0');
                    // Permissions will be handled through our permissions.js checks
                } else {
                    // Fall back to requiring Administrator permission if no role found
                    command.setDefaultMemberPermissions(PermissionFlagsBits.Administrator);
                }
                
                return addOptionsToCommand(command, cmd.options).toJSON();
            });
            
        // Task system commands - visible to those with task role
        const taskCmds = Object.entries(standardCommandsList)
            .filter(([name]) => commandCategories[name] === COMMAND_CATEGORIES.TASK)
            .map(([name, cmd]) => {
                const command = new SlashCommandBuilder()
                    .setName(name)
                    .setDescription(cmd.description);
                
                // Set appropriate permissions based on what we found
                if (taskRoleId || adminRoleId) {
                    // If we found task or admin roles, restrict by default
                    // Use "0" to restrict to no one by default
                    command.setDefaultMemberPermissions('0');
                    // Permissions will be handled through our permissions.js checks
                } else {
                    // Fall back to a reasonable default permission if no roles found
                    command.setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages);
                }
                
                return addOptionsToCommand(command, cmd.options).toJSON();
            });
        
        // Register all guild commands
        await guild.commands.set([...adminCmds, ...taskCmds]);

        log.success('registerGuildCommands', {
            guildId: guild.id,
            adminCommands: adminCmds.length,
            taskCommands: taskCmds.length
        });
        
        // The permissions.set approach is deprecated in newer Discord.js versions
        // We're using defaultMemberPermissions instead
        // No need to set permissions after registration
        
        return true;
    } catch (error) {
        log.error('registerGuildCommands', error, { guildId: guild.id, guildName: guild.name });
        return false;
    }
}

// Update the exports at the bottom of the file
module.exports = {
    client,
    registerGuildCommands
};

/** Stop everything that writes. Resolves once a state pass already running has finished. */
function stopWriters() {
    scheduler.stopScheduler();
    archiveSweep.stopArchiveSweep();
    archiveCatchUp.stopArchiveCatchUp();
    archiveImport.stopImporter();
    return stateSync.stopStateSync();
}

// PM2's kill timeout is 1.6 s; the last state pass gets most of it.
const FINAL_SYNC_MS = 1000;

/**
 * One last state pass, so the store holds what this process wrote since the
 * previous one: in central mode the next holder reconciles from it, and on-node
 * it keeps the store's copy current for a cutover.
 */
async function finalSync() {
    if (!DataStore.configured() || (central && central.token() === null)) return;
    const ds = DataStore.fromEnv();
    try {
        await Promise.race([
            stateSync.runSync(ds, { deletes: Boolean(central) }),
            new Promise((r) => { setTimeout(r, FINAL_SYNC_MS).unref(); }),
        ]);
    } finally {
        ds.close();
    }
}

// Graceful shutdown handling for PM2
async function shutdown(signal) {
    log.info('shutdown', { signal });
    try {
        await stopWriters();
        await finalSync();
        // Handed back rather than left to lapse: the standby takes over now,
        // not a TTL from now.
        if (central) await central.stop();
        if (global.__webhookServer) {
            await new Promise((resolve) => global.__webhookServer.close(resolve));
        }
        client.destroy();
        log.success('shutdown', { message: 'Discord client disconnected' });
        process.exit(0);
    } catch (error) {
        log.error('shutdown', error);
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// `kill -USR2 <bot pid>` applies /archiverepair to every archived guild, from
// the host. The bot's own session does the Discord calls; nothing leaves it.
process.on('SIGUSR2', () => {
    if (!client.isReady()) {
        log.warn('archiveRepairSignal', { status: 'ignored', reason: 'client not ready' });
        return;
    }
    log.info('archiveRepairSignal', { status: 'started' });
    archiveRepair.repairAll({ rest: client.rest })
        .then((results) => log.success('archiveRepairSignal', { results: JSON.stringify(results) }))
        .catch((error) => log.error('archive_repair_signal', error));
});

// A configured root that is missing means its disk is not mounted; starting
// anyway would rebuild an empty Output on the root filesystem.
try {
    assertOutputRoot();
} catch (err) {
    log.error('output_root', err);
    process.exit(1);
}

// A host missing its state or archive index rebuilds them from the store
// before anything reads them (lib/storeRestore.js). One that cannot does not
// start: empty, it would drop every reminder and then overwrite the store's.
// A store that does not answer is waited out here, not exited on: PM2 would
// only restart the process into the same read (issue #42).
async function restore() {
    if (!DataStore.configured()) return;
    const ds = DataStore.fromEnv();
    let lastWhy = null;
    try {
        const counts = await retryUntil(() => restoreFromStore(ds), {
            onRetry: (err, attempt, delayMs) => {
                const details = { attempt, retryInS: Math.round(delayMs / 1000) };
                if (err.message !== lastWhy) log.error('restore_retry', err, details);
                else log.warn('restoreRetry', { ...details, error: err.message });
                lastWhy = err.message;
            },
        });
        if (Object.values(counts).some(Boolean)) log.success('restoreFromStore', counts);
    } finally {
        ds.close();
    }
}

// Archive batches fetched from the store go into the guild's archive.db.
async function ingestFetched(guildId, files) {
    await archive.initializeDatabaseIfNeeded(guildId);
    await archive.ingestArchiveFiles(guildId, files);
}

// New archive batches go up within minutes of the run that wrote them.
archive.onArchived(() => archiveImport.requestSoon());

async function login() {
    await client.login(process.env.DISCORD_TOKEN);
    log.success('login', { message: 'Login successful' });
}

/**
 * Central mode: /health listens at once (503 while waiting), then the lease,
 * then the reconcile against the store, and only then the Discord login. No
 * scheduler, reminder or archive can run before it: they start on clientReady.
 */
async function startCentral() {
    global.__webhookServer = startWebhookServer({ discordClient: client, central });
    central.onLost = (why) => handleLeaseLost({ why, stopWriters, client, server: global.__webhookServer });
    await bootCentral({
        central,
        login,
        reconcile: async (ds) => {
            // A fresh host first gets its state and archive indexes as
            // on-node; then the store wins for state. The archive records
            // this node has not seen come after login (lib/archiveCatchUp.js):
            // the bot does not need them to serve.
            const restored = await restoreFromStore(ds);
            const state = await reconcileState(ds);
            return { ...restored, ...state };
        },
    });
}

(central ? startCentral() : restore().then(login))
    .catch(err => {
        // A standby told to stop while it waited: shutdown() exits.
        if (central && central.stopping) return;
        log.error('startup', err);
        process.exit(1);
    });
