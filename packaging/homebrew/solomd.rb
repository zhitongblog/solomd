cask "solomd" do
  version "5.6.6"
  sha256 "e05447d7e46c6408c2ea82c1ca3ae2eeb2243f700b02cec6f460b6dd2f65df91"

  url "https://github.com/zhitongblog/solomd/releases/download/v#{version}/SoloMD_#{version}_universal.dmg"
  name "SoloMD"
  desc "Local-first Markdown editor with mindmap, whiteboards, E2EE sync, and AI"
  homepage "https://solomd.app/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on :macos

  app "SoloMD.app"

  zap trash: [
    "~/Library/Application Scripts/app.solomd.quicklook",
    "~/Library/Application Support/app.solomd",
    "~/Library/Caches/app.solomd",
    "~/Library/Containers/app.solomd.quicklook",
    "~/Library/HTTPStorages/app.solomd.binarycookies",
    "~/Library/Preferences/app.solomd.plist",
    "~/Library/Saved Application State/app.solomd.savedState",
    "~/Library/WebKit/app.solomd",
  ]
end
