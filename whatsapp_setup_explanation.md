# How We Built the DocSlot WhatsApp Reminder System

This document breaks down the entire WhatsApp automation system we built for DocSlot. It is designed to be highly reliable, running entirely in the background to keep patients informed about their upcoming appointments.

## 1. The Core Technology: Meta WhatsApp Cloud API
Instead of using unofficial web-scraping libraries (like `whatsapp-web.js`), DocSlot is integrated directly with the official **Meta WhatsApp Cloud API (Graph API v19.0)**. 
*   **Why?** This ensures 100% reliable delivery, no risk of our number getting banned, and the ability to send rich, pre-approved message templates.
*   **Configuration:** We store the sensitive `META_WA_ACCESS_TOKEN` and `META_WA_PHONE_NUMBER_ID` securely in our `.env` file.

## 2. The Message Payload (Template)
We use a pre-approved Meta WhatsApp template (e.g., `appointment_confirmation`). When our server triggers a message, it dynamically injects the appointment variables directly into the template components:
*   Patient Name
*   Date of Appointment
*   Doctor Name
*   Department
*   Token Number

*Bonus:* The system is configured to optionally attach a **rich image header** to the WhatsApp message to make it look incredibly professional.

## 3. The `sendWhatsAppReminder` Function
In `server.js`, we have a dedicated `sendWhatsAppReminder` asynchronous function. Here is what it handles behind the scenes:
*   **Sanitization:** It takes the raw phone number, strips out any spaces or dashes, and checks the length. If it's a 10-digit Indian number, it automatically prefixes the `91` country code required by Meta's API.
*   **Error Handling:** If the access token expires (401 Error) or a phone number isn't registered on WhatsApp, it catches the error so the server doesn't crash, logging it for us to review.

## 4. How and When Messages are Triggered
The system fires WhatsApp messages in two distinct ways:

### A. Instant Booking Confirmation
As soon as a patient finalizes an appointment on the platform, an API route (`/api/appointments`) immediately invokes the WhatsApp function, sending an instant confirmation to the patient's phone.

### B. The Automated Daily "Cron Job"
To handle reminders, we use a library called `node-cron`. 
*   **Schedule:** Every night at **12:45 AM**, our server automatically wakes up and runs a background script.
*   **Logic:** It queries our Supabase database to find *all* appointments scheduled for today, plus the next 5 days.
*   **Execution:** It batches these appointments, securely pulls the patients' phone numbers, and fires off both an Email and a WhatsApp reminder to ensure they show up on time. We also built a `/api/test-reminder` route so we can manually trigger this script during testing!
