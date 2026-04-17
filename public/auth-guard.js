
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
    }
})();
