# Email testing script with ZeptoMail
# Usage: ./test-email.ps1 [recipient-email]

param (
    [string]$RecipientEmail = ""
)

# If no recipient provided, prompt for one
if (-not $RecipientEmail) {
    $RecipientEmail = Read-Host "Enter recipient email address"
}

# Validate email format
if (-not ($RecipientEmail -match "^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$")) {
    Write-Host "Invalid email format: $RecipientEmail" -ForegroundColor Red
    exit 1
}

Write-Host "Testing ZeptoMail integration..." -ForegroundColor Cyan
Write-Host "Sending test email to $RecipientEmail..." -ForegroundColor Yellow

# Run the Node.js test script with the provided email
node test-email.js $RecipientEmail

# Check exit code
if ($LASTEXITCODE -eq 0) {
    Write-Host "`nEmail test completed successfully!" -ForegroundColor Green
} else {
    Write-Host "`nEmail test failed with error code $LASTEXITCODE" -ForegroundColor Red
}
