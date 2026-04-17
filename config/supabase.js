require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_URL;

// Use service_role key for server-side — bypasses RLS so inserts/deletes work
// Falls back to anon key if service key not set yet
const supabaseKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

if (!process.env.SUPABASE_SERVICE_KEY) {
    console.warn('[Supabase] WARNING: Using anon key — RLS policies may block writes. Add SUPABASE_SERVICE_KEY to .env');
}

const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false } // server-side: don't persist sessions
});

module.exports = supabase;