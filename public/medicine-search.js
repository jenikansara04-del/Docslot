/**
 * MedicineSearch - Helper module for searching drug names and strengths
 * using the unified local server proxy (LHC Clinical Tables API).
 */
const MedicineSearch = {
    cache: [], // Stores [{name, strengths}, ...] from latest search

    /**
     * Search for drugs and their strengths.
     * @param {string} query - The search term
     * @returns {Promise<string[]>} - A list of drug name strings
     */
    async search(query) {
        if (!query || query.length < 2) return [];
        try {
            const url = `/api/medicine/search?terms=${encodeURIComponent(query)}`;
            const response = await fetch(url);
            const data = await response.json();
            
            if (data.success && data.results) {
                this.cache = data.results; // Save for strength lookup
                return data.results.map(r => r.name);
            }
            return [];
        } catch (error) {
            console.error('MedicineSearch Error:', error);
            return [];
        }
    },

    /**
     * Get strengths for a drug name from the local cache.
     * @param {string} name - The drug name
     * @returns {string[]} - List of strength strings
     */
    getStrengthsFromCache(name) {
        const drug = this.cache.find(r => r.name === name);
        return drug ? drug.strengths : [];
    },

    // --- LEGACY WRAPPERS FOR COMPATIBILITY ---
    async searchNames(query) {
        return this.search(query);
    },
    async getStrengths(name) {
        return this.getStrengthsFromCache(name);
    }
};

if (typeof window !== 'undefined') {
    window.MedicineSearch = MedicineSearch;
}
