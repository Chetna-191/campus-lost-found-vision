/**
 * Email OTP & Notification Delivery Helper
 * Handles generation, secure hashing, email sending via Nodemailer, and verification of OTPs.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const supabase = require('./db');

// Strict password regex: at least 1 lowercase, 1 uppercase, 1 digit, 1 special symbol (not alphanumeric or space), 8-64 chars
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,64}$/;

/**
 * Validates password against the strict campus password rule:
 * - At least 8 characters, maximum 64 characters
 * - At least one uppercase letter [A-Z]
 * - At least one lowercase letter [a-z]
 * - At least one digit [0-9]
 * - At least one special symbol [^A-Za-z0-9\s] (any character not letter, digit or space)
 * - No spaces allowed
 * Uses regex: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,64}$/
 */
function validatePasswordSecurity(password, _unused = {}) {
    if (!password || typeof password !== 'string') {
        return { valid: false, error: 'Password is required.' };
    }

    if (/\s/.test(password)) {
        return { valid: false, error: 'Password must not contain spaces.' };
    }

    if (password.length < 8) {
        return { valid: false, error: 'Password must be at least 8 characters long.' };
    }

    if (password.length > 64) {
        return { valid: false, error: 'Password must not exceed 64 characters.' };
    }

    if (!PASSWORD_REGEX.test(password)) {
        return {
            valid: false,
            error: 'Password must contain at least one uppercase letter, one lowercase letter, one digit, and one special symbol.'
        };
    }

    return { valid: true };
}

/**
 * Creates and sends a 6-digit OTP for a given email and purpose
 */
async function generateAndSendOtp(email, purpose = 'verification') {
    const cleanEmail = email.trim().toLowerCase();
    
    // Generate secure 6-digit random code
    const otp = crypto.randomInt(100000, 999999).toString();

    // Hash the OTP before database insertion
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Invalidate / remove previous pending OTPs for this email and purpose
    await supabase
        .from('email_otp')
        .delete()
        .eq('email', cleanEmail)
        .eq('purpose', purpose);

    // Insert new OTP record
    const { error: insertErr } = await supabase
        .from('email_otp')
        .insert([{
            email: cleanEmail,
            otp_hash: otpHash,
            purpose,
            expires_at: expiresAt.toISOString(),
            attempts: 0
        }]);

    if (insertErr) {
        console.error('[OTP] Failed to persist OTP:', insertErr.message);
        throw new Error('Could not generate verification code. Please try again.');
    }

    const subject = purpose === 'password_reset'
        ? 'Campus Lost & Found - Password Reset Code'
        : 'Campus Lost & Found - Email Verification Code';

    const purposeLabel = purpose === 'password_reset' ? 'Password Reset' : 'Email Verification';

    const htmlContent = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 500px; margin: 0 auto; padding: 24px; border: 1px solid #e0dfd5; border-radius: 12px; background-color: #fbf8f2;">
            <div style="text-align: center; margin-bottom: 20px;">
                <h2 style="color: #9a1a1b; margin: 0; font-size: 24px;">Campus Lost &amp; Found</h2>
                <p style="color: #636154; margin: 4px 0 0; font-size: 14px;">${purposeLabel}</p>
            </div>
            <div style="background-color: #ffffff; padding: 20px; border-radius: 8px; text-align: center; border: 1px solid #e0dfd5;">
                <p style="margin: 0 0 12px; color: #2b2b26; font-size: 15px;">Use the 6-digit code below to complete your request:</p>
                <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #9a1a1b; padding: 12px 0;">
                    ${otp}
                </div>
                <p style="margin: 12px 0 0; color: #767569; font-size: 13px;">This code is valid for <strong>10 minutes</strong>. Do not share it with anyone.</p>
            </div>
            <p style="text-align: center; margin-top: 18px; color: #a19f91; font-size: 12px;">If you did not request this email, please ignore it.</p>
        </div>
    `;

    const textContent = `Your Campus Lost & Found ${purposeLabel} code is: ${otp} (valid for 10 minutes).`;

    // Check Brevo HTTPS Email API first (works on Render free tier where SMTP ports are blocked)
    const brevoApiKey = (process.env.BREVO_API_KEY || '').trim();
    const isSmtpConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_USER);

    if (brevoApiKey) {
        try {
            const fromMatch = (process.env.SMTP_FROM || '').match(/<([^>]+)>/);
            const senderEmail = (process.env.BREVO_SENDER_EMAIL || process.env.SMTP_USER || (fromMatch ? fromMatch[1] : '')).trim();
            if (!senderEmail) {
                throw new Error('BREVO_SENDER_EMAIL or SMTP_USER must be set when using BREVO_API_KEY.');
            }

            const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'api-key': brevoApiKey,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: 'Campus Lost & Found', email: senderEmail },
                    to: [{ email: cleanEmail }],
                    subject,
                    htmlContent,
                    textContent
                })
            });

            if (!brevoRes.ok) {
                const errText = await brevoRes.text();
                throw new Error(`Brevo API ${brevoRes.status}: ${errText}`);
            }

            console.log(`[OTP] Brevo email sent to ${cleanEmail} for ${purpose}`);
        } catch (emailErr) {
            console.error('[OTP] Brevo send failed:', emailErr.message);
            if (process.env.NODE_ENV !== 'production') {
                console.log(`\n==================================================`);
                console.log(`[DEV OTP FALLBACK] Recipient: ${cleanEmail} | Purpose: ${purpose}`);
                console.log(`[DEV OTP FALLBACK] 6-Digit Code: >>> ${otp} <<<`);
                console.log(`==================================================\n`);
            } else {
                throw new Error('Failed to send verification email. Please contact support.');
            }
        }
    } else if (isSmtpConfigured) {
        try {
            const transporter = nodemailer.createTransport({
                host: process.env.SMTP_HOST,
                port: parseInt(process.env.SMTP_PORT || '587', 10),
                secure: process.env.SMTP_SECURE === 'true',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                }
            });

            await transporter.sendMail({
                from: process.env.SMTP_FROM || `"Campus Lost & Found" <${process.env.SMTP_USER}>`,
                to: cleanEmail,
                subject,
                text: textContent,
                html: htmlContent
            });

            console.log(`[OTP] Email sent to ${cleanEmail} for ${purpose}`);
        } catch (emailErr) {
            console.error('[OTP] SMTP send failed:', emailErr.message);
            // If development fallback allowed
            if (process.env.NODE_ENV !== 'production') {
                console.log(`\n==================================================`);
                console.log(`[DEV OTP FALLBACK] Recipient: ${cleanEmail} | Purpose: ${purpose}`);
                console.log(`[DEV OTP FALLBACK] 6-Digit Code: >>> ${otp} <<<`);
                console.log(`==================================================\n`);
            } else {
                throw new Error('Failed to send verification email. Please contact support.');
            }
        }
    } else {
        // Neither Brevo nor SMTP configured: print in console if non-production
        if (process.env.NODE_ENV !== 'production') {
            console.log(`\n==================================================`);
            console.log(`[DEV OTP] Recipient: ${cleanEmail} | Purpose: ${purpose}`);
            console.log(`[DEV OTP] 6-Digit Code: >>> ${otp} <<< (Expires in 10 mins)`);
            console.log(`==================================================\n`);
        } else {
            console.warn('[OTP] Warning: Neither BREVO_API_KEY nor SMTP is configured in production environment.');
        }
    }

    return true;
}

/**
 * Verifies an OTP code for a given email and purpose
 */
async function verifyOtp(email, otp, purpose = 'verification') {
    const cleanEmail = email.trim().toLowerCase();

    // Query newest OTP for this email & purpose
    const { data: record, error } = await supabase
        .from('email_otp')
        .select('*')
        .eq('email', cleanEmail)
        .eq('purpose', purpose)
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (error || !record) {
        return { success: false, error: 'Invalid or expired verification code. Please request a new one.' };
    }

    // Check expiry
    if (new Date() > new Date(record.expires_at)) {
        await supabase.from('email_otp').delete().eq('id', record.id);
        return { success: false, error: 'Verification code has expired. Please request a new one.' };
    }

    // Check attempts limit (max 5)
    if (record.attempts >= 5) {
        await supabase.from('email_otp').delete().eq('id', record.id);
        return { success: false, error: 'Maximum attempts exceeded. Please request a new verification code.' };
    }

    // Verify hash
    const isMatch = await bcrypt.compare(otp.trim(), record.otp_hash);

    if (!isMatch) {
        const nextAttempts = (record.attempts || 0) + 1;
        await supabase
            .from('email_otp')
            .update({ attempts: nextAttempts })
            .eq('id', record.id);

        const remaining = 5 - nextAttempts;
        return { 
            success: false, 
            error: remaining > 0 
                ? `Invalid verification code. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`
                : 'Invalid verification code. Maximum attempts exceeded.'
        };
    }

    // Successfully verified: remove the OTP so it cannot be reused
    await supabase.from('email_otp').delete().eq('id', record.id);

    return { success: true };
}

module.exports = {
    validatePasswordSecurity,
    generateAndSendOtp,
    verifyOtp
};

