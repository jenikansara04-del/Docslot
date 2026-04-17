const supabase = require('../config/supabase');

async function checkDoctors() {
    const { data, error } = await supabase
        .from('doctor_profiles')
        .select('*')
        .limit(1);
    
    if (error) {
        console.error("Error:", error.message);
    } else {
        console.log("Doctor Profiles columns:", data.length > 0 ? Object.keys(data[0]) : "No data");
    }
}

checkDoctors();
