#!/bin/bash
# Deploy to a temporary preview URL (does NOT touch the live site)
# Usage: ./deploy-preview.sh
# Usage with custom name: ./deploy-preview.sh metrics-feature

FIREBASE="/Users/nicolasj/.nvm/versions/node/v22.14.0/bin/node /Users/nicolasj/.nvm/versions/node/v22.14.0/lib/node_modules/firebase-tools/lib/bin/firebase.js"
CHANNEL=${1:-preview}

echo "🔍 Deploying to preview channel: $CHANNEL"
echo "   Live site will NOT be affected."
echo ""

$FIREBASE hosting:channel:deploy "$CHANNEL" --expires 7d

echo ""
echo "✅ Preview deployed. Link above is live for 7 days."
echo "   To go live: ./deploy-live.sh"
