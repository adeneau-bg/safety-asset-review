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
    res.status(200).send('Database setup complete');
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
};