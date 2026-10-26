const { neon } = require('@neondatabase/serverless');

module.exports = async (req, res) => {
  const sql = neon(process.env.DATABASE_URL);

  try {
    await sql`
      CREATE TABLE IF NOT EXISTS submissions (
        id SERIAL PRIMARY KEY,
        submitter_id TEXT NOT NULL,
        project_name TEXT NOT NULL,
        deadline TEXT,
        safety_groups JSONB,
        is_drone BOOLEAN DEFAULT FALSE,
        use_case TEXT,
        asset_link TEXT,
        uploaded_files JSONB,
        status TEXT DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW()
      )
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS contact_groups (
        id SERIAL PRIMARY KEY,
        label TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('safety_contact', 'drone_approver', 'admin')),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS contact_group_members (
        id SERIAL PRIMARY KEY,
        group_id INTEGER REFERENCES contact_groups(id) ON DELETE CASCADE,
        slack_user_id TEXT NOT NULL,
        slack_display_name TEXT,
        added_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(group_id, slack_user_id)
      )
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id SERIAL PRIMARY KEY,
        admin_user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        details JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `;

    // Insert default admin user
    const existingAdmin = await sql`
      SELECT id FROM contact_groups WHERE type = 'admin' LIMIT 1
    `;

    if (existingAdmin.length === 0) {
      const adminGroup = await sql`
        INSERT INTO contact_groups (label, type)
        VALUES ('Administrators', 'admin')
        RETURNING id
      `;

      await sql`
        INSERT INTO contact_group_members (group_id, slack_user_id, slack_display_name)
        VALUES (${adminGroup[0].id}, 'U075X393XMG', 'Andrew')
      `;
    }

    res.status(200).send('Database setup complete');
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
};