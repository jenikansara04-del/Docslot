const supabase = require('../config/supabase');

async function checkTables() {
    console.log("Checking tables...");
    
    // Check appointments table structure
    const { data: aptData, error: aptError } = await supabase
        .from('appointments')
        .select('*')
        .limit(1);
    
    if (aptError) {
        console.error("Error fetching appointments:", aptError.message);
    } else {
        console.log("Appointments found:", aptData.length);
        if (aptData.length > 0) {
            console.log("Columns:", Object.keys(aptData[0]));
        }
    }

    // Check doctors table
    const { data: docData, error: docError } = await supabase
        .from('doctors')
        .select('*')
        .limit(1);
    
    if (docError) {
        console.error("Error fetching doctors:", docError.message);
    } else {
        console.log("Doctors found:", docData.length);
        if (docData.length > 0) {
            console.log("Columns:", Object.keys(docData[0]));
        }
    }
}

checkTables();
