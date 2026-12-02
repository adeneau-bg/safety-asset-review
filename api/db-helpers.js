const { Pool, neonConfig } = require('@neondatabase/serverless');
const ws = require('ws');
neonConfig.webSocketConstructor = ws;

const getPool = () => new Pool({ connectionString: process.env.DATABASE_URL });

// Check if a user is an admin
const isAdmin = async (userId) => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT m.id FROM contact_group_members m
     JOIN contact_groups g ON g.id = m.group_id
     WHERE g.type = 'admin' AND m.slack_user_id = $1`,
    [userId]
  );
  await pool.end();
  return rows.length > 0;
};

// Check if a user is authorized to approve
const isAuthorizedApprover = async (userId) => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT m.id FROM contact_group_members m
     JOIN contact_groups g ON g.id = m.group_id
     WHERE g.type IN ('safety_contact', 'drone_approver') AND m.slack_user_id = $1`,
    [userId]
  );
  await pool.end();
  return rows.length > 0;
};

// Get all groups
const getAllGroups = async () => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT g.*, COUNT(m.id) as member_count
     FROM contact_groups g
     LEFT JOIN contact_group_members m ON m.group_id = g.id
     GROUP BY g.id
     ORDER BY g.type, g.label`
  );
  await pool.end();
  return rows;
};

// Get members of a group
const getGroupMembers = async (groupId) => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT * FROM contact_group_members WHERE group_id = $1 ORDER BY slack_display_name`,
    [groupId]
  );
  await pool.end();
  return rows;
};

// Get all safety contact groups
const getSafetyContactGroups = async () => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT * FROM contact_groups WHERE type = 'safety_contact' ORDER BY label`
  );
  await pool.end();
  return rows;
};

// Get all drone approver user IDs
const getDroneApproverIds = async () => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT m.slack_user_id FROM contact_group_members m
     JOIN contact_groups g ON g.id = m.group_id
     WHERE g.type = 'drone_approver'`
  );
  await pool.end();
  return rows.map(r => r.slack_user_id);
};

// Get all approver user IDs (safety contacts + drone approvers)
const getAllApproverIds = async () => {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT DISTINCT m.slack_user_id FROM contact_group_members m
     JOIN contact_groups g ON g.id = m.group_id
     WHERE g.type IN ('safety_contact', 'drone_approver')`
  );
  await pool.end();
  return rows.map(r => r.slack_user_id);
};

// Log an admin action
const logAdminAction = async (adminUserId, action, details) => {
  const pool = getPool();
  await pool.query(
    `INSERT INTO admin_audit_log (admin_user_id, action, details) VALUES ($1, $2, $3)`,
    [adminUserId, action, JSON.stringify(details)]
  );
  await pool.end();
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
  getPool,
};
