#!/bin/bash
# Deploy to the live production site (mysdrtracker.com)
# Usage: ./deploy-live.sh

FIREBASE="/Users/nicolasj/.nvm/versions/node/v22.14.0/bin/node /Users/nicolasj/.nvm/versions/node/v22.14.0/lib/node_modules/firebase-tools/lib/bin/firebase.js"

echo "🚀 Deploying to PRODUCTION (mysdrtracker.com)"
echo ""

$FIREBASE deploy --only hosting

echo ""
echo "✅ Live site updated."
