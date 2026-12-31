cask "solomd" do
  version "5.8.3"
  sha256 "385edb14eb54783b34e532c2d383126a35c506a4d0b906d7df68c56f776e055a"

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
