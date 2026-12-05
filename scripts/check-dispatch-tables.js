const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: '.env.local' });

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing Supabase credentials in .env.local');
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseServiceKey);

async function checkDispatchTables() {
    let hasErrors = false;

    for (const table of ['notifications', 'police_stations']) {
        const { data, error } = await supabase.from(table).select('id').limit(1);

        if (error) {
            hasErrors = true;
            console.error(`✗ ${table}: ${error.message}`);
        } else {
            console.log(`✓ ${table} is available (${data.length} sample rows returned).`);
        }
    }

    if (hasErrors) process.exitCode = 1;
}

checkDispatchTables().catch(error => {
    console.error('Unexpected error checking dispatch tables:', error);
    process.exitCode = 1;
});
