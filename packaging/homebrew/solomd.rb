cask "solomd" do
  version "5.6.5"
  sha256 "dbb1dcee665d6a47d4c40147c94d88d94f7a350d288ab2a37d0b311f3dc6bf1e"

  url "https://github.com/zhitongblog/solomd/releases/download/v#{version}/SoloMD_#{version}_universal.dmg",
      verified: "github.com/zhitongblog/solomd/"
  name "SoloMD"
  desc "Local-first Markdown editor with mindmap, whiteboards, E2EE sync, and AI"
  homepage "https://solomd.app/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: ">= :catalina"

  app "SoloMD.app"

  zap trash: [
    "~/Library/Application Support/app.solomd",
    "~/Library/Caches/app.solomd",
    "~/Library/Preferences/app.solomd.plist",
    "~/Library/Saved Application State/app.solomd.savedState",
  ]
end
