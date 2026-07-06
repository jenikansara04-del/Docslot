
(function() {
    // Check local storage for session
    let session = localStorage.getItem('docslot_session');
    
    // Check if Supabase auto-saved a session (e.g. from Google OAuth)
    if (!session) {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
                session = localStorage.getItem(key);
                break;
            }
        }
    }
    
    if (!session) {
        // If not logged in, redirect immediately
        window.location.replace('/sign-in_sign-up.html');
    } else {
        // Advanced role-based and verification guarding
        const profileStr = localStorage.getItem('docslot_profile');
        if (profileStr) {
            try {
                const profile = JSON.parse(profileStr);
                const path = window.location.pathname;
                
                // If the user is a doctor
                if (profile.role === 'doctor') {
                    // Check if they are verified
                    if (profile.is_verified === false) {
                        // Unverified doctors can only access the waiting page
                        if (path.includes('doctor-') && !path.includes('waiting-verification.html')) {
                            window.location.replace('/waiting-verification.html');
                        }
                    }
                }
            } catch (e) {
                console.error("Auth guard error:", e);
            }
        }
    }
})();
