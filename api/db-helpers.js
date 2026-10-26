const { neon } = require('@neondatabase/serverless');

const getDb = () => neon(process.env.DATABASE_URL);

// Check if a user is an admin
const isAdmin = async (userId) => {
  const sql = getDb();
  const result = await sql`
    SELECT m.id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type = 'admin' AND m.slack_user_id = ${userId}
  `;
  return result.length > 0;
};

// Check if a user is authorized to approve (safety contact or drone approver)
const isAuthorizedApprover = async (userId) => {
  const sql = getDb();
  const result = await sql`
    SELECT m.id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type IN ('safety_contact', 'drone_approver') AND m.slack_user_id = ${userId}
  `;
  return result.length > 0;
};

// Get all groups
const getAllGroups = async () => {
  const sql = getDb();
  return await sql`
    SELECT g.*, COUNT(m.id) as member_count
    FROM contact_groups g
    LEFT JOIN contact_group_members m ON m.group_id = g.id
    GROUP BY g.id
    ORDER BY g.type, g.label
  `;
};

// Get members of a group
const getGroupMembers = async (groupId) => {
  const sql = getDb();
  return await sql`
    SELECT * FROM contact_group_members
    WHERE group_id = ${groupId}
    ORDER BY slack_display_name
  `;
};

// Get all safety contact groups (for submission modal dropdown)
const getSafetyContactGroups = async () => {
  const sql = getDb();
  return await sql`
    SELECT * FROM contact_groups
    WHERE type = 'safety_contact'
    ORDER BY label
  `;
};

// Get all drone approver user IDs
const getDroneApproverIds = async () => {
  const sql = getDb();
  const result = await sql`
    SELECT m.slack_user_id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type = 'drone_approver'
  `;
  return result.map(r => r.slack_user_id);
};

// Get all approver user IDs (safety contacts + drone approvers)
const getAllApproverIds = async () => {
  const sql = getDb();
  const result = await sql`
    SELECT DISTINCT m.slack_user_id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type IN ('safety_contact', 'drone_approver')
  `;
  return result.map(r => r.slack_user_id);
};

// Log an admin action
const logAdminAction = async (adminUserId, action, details) => {
  const sql = getDb();
  await sql`
    INSERT INTO admin_audit_log (admin_user_id, action, details)
    VALUES (${adminUserId}, ${action}, ${JSON.stringify(details)})
  `;
};

module.exports = {
  isAdmin,
  isAuthorizedApprover,
  getAllGroups,
  getGroupMembers,
  getSafetyContactGroups,
  getDroneApproverIds,
  getAllApproverIds,
  logAdminAction,
  getDb,
};