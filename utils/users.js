const fs = require('fs');
const path = require('path');

const { outputPath } = require('../lib/paths');

const BASE_PATH = outputPath('tasklist');

module.exports = {
    getGuildPath,
    getDisplayName,
};

function getGuildPath(guildId) {
    return path.join(BASE_PATH, guildId);
}

// Get the file path for the users.json file
function getUsersFilePath(guildId) {
    return path.join(getGuildPath(guildId), 'users.json');
}

// Load or initialize the users data
function loadUsers(guildId) {
    const usersFilePath = getUsersFilePath(guildId);
    if (fs.existsSync(usersFilePath)) {
        return JSON.parse(fs.readFileSync(usersFilePath, 'utf-8'));
    }
    return {};
}

// Get display name by userId
function getDisplayName(userId, guildId) {
    const users = loadUsers(guildId);
    return users[userId] || "Unassigned";
}

