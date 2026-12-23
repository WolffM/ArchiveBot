/**
 * Mock utilities for filesystem operations
 * Allows testing file I/O without touching real files
 */

/**
 * Creates mock tasks data structure
 */
function createMockTasksData(tasks = []) {
    return {
        tasks: tasks.map((task, index) => ({
            id: task.id || index + 1,
            name: task.name || `Task ${index + 1}`,
            createdDate: task.createdDate || new Date().toISOString(),
            status: task.status || 'New',
            assigned: task.assigned || '',
            category: task.category || '',
            ...task
        }))
    };
}

/**
 * Creates mock permissions data structure
 */
function createMockPermissions(overrides = {}) {
    return {
        adminUsers: [],
        taskUsers: [],
        lastUpdated: new Date().toISOString(),
        ...overrides
    };
}

/**
 * Creates mock color roles data structure
 */
function createMockColorRoles(roles = []) {
    return {
        roles: roles.map((role, index) => ({
            id: role.id || `role-${index}`,
            name: role.name || `Color ${index}`,
            hexColor: role.hexColor || '#FF0000',
            ...role
        }))
    };
}

module.exports = {
    createMockTasksData,
    createMockPermissions,
    createMockColorRoles
};
