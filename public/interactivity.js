/**
 * DocSlot Homepage Interactivity
 * Handles: Interactive Care Journey, Bento Card Entrance
 */

document.addEventListener('DOMContentLoaded', () => {
    initJourneyInteraction();
    initBentoAnimations();
});

/**
 * Interactive Care Journey Logic
 * Switches preview content based on the active step card
 */
function initJourneyInteraction() {
    const journeyCards = document.querySelectorAll('.journey-card');
    const previewContents = document.querySelectorAll('.preview-content');

    journeyCards.forEach(card => {
        card.addEventListener('click', () => {
            const step = card.getAttribute('data-step');

            // Update active card
            journeyCards.forEach(c => c.classList.remove('active'));
            card.classList.add('active');

            // Update active preview with fade animation
            previewContents.forEach(content => {
                content.classList.remove('active');
                if (content.id === `step-${step}-preview`) {
                    content.classList.add('active');
                }
            });
        });
    });
}

/**
 * Subtle Bento Card Entrance
 * Using GSAP for a refined, premium feel
 */
function initBentoAnimations() {
    if (typeof gsap !== 'undefined') {
        gsap.from('.bento-item', {
            y: 30,
            opacity: 0,
            duration: 0.8,
            stagger: 0.15,
            ease: "power2.out",
            scrollTrigger: {
                trigger: '.bento-grid',
                start: 'top 80%'
            }
        });
    }
}
