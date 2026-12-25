import SwiftUI

/// First launch: the mark, one line, and two equal ways in. The how-to is a
/// single hint, because the QR is one tap away on the computer; without a
/// Ciaobot yet, a link to the website's setup guide.
struct WelcomeView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            VStack(spacing: 10) {
                BrandMark(size: 104)
                Text("ciao.")
                    .font(.system(size: 48, weight: .heavy, design: .default))
                    .tracking(-1.8)
                    .foregroundStyle(Color("InkColor"))
                    .padding(.top, 18)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityLabel(tr("Ciao. Welcome to Ciaobot."))
                Text(tr("Your Ciaobot, in your pocket."))
                    .font(.title3)
                    .foregroundStyle(Color("MutedInkColor"))
            }
            Spacer(minLength: 24)
            VStack(spacing: 12) {
                Button {
                    model.addServer(.scan)
                } label: {
                    Label(tr("Scan QR Code"), systemImage: "qrcode.viewfinder")
                        .font(.headline)
                        .foregroundStyle(Color("OnAccentColor"))
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.borderedProminent)

                Button {
                    model.addServer(.type)
                } label: {
                    Label(tr("Enter Address"), systemImage: "keyboard")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.bordered)
                .tint(Color("InkColor"))

                Text(markdown(tr("The QR is in **Settings → Devices** on the computer running Ciaobot.")))
                    .font(.footnote)
                    .foregroundStyle(Color("MutedInkColor"))
                    .multilineTextAlignment(.center)
                    .padding(.top, 6)
                    .padding(.horizontal, 12)

                // No Ciaobot running yet: the website walks through the Mac app
                // or a Linux server, and connecting this phone to it.
                Link(destination: URL(string: "https://www.raffaelefarinaro.com/ciaobot/ios.html#start")!) {
                    Text(markdown(tr("No Ciaobot yet? **Set it up on your Mac or a server**")))
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                }
                .tint(Color.accentColor)
            }
            .controlSize(.large)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxWidth: 520)
        .frame(maxWidth: .infinity)
        .background(Color("CanvasColor").ignoresSafeArea())
    }

    /// Not a `LocalizedStringKey`, which would look the text up again in the
    /// system's language.
    private func markdown(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text)) ?? AttributedString(text)
    }
}

/// The app icon's mark on a soft amber glow; it breathes while `pulsing`.
struct BrandMark: View {
    var size: CGFloat

    var body: some View {
        Image("Mark")
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous))
            .shadow(color: Color.accentColor.opacity(0.28), radius: 24, y: 12)
            .background {
                Circle()
                    .fill(RadialGradient(colors: [Color.accentColor.opacity(0.14), .clear],
                                         center: .center, startRadius: 0, endRadius: size * 1.7))
                    .frame(width: size * 3.4, height: size * 3.4)
                    .allowsHitTesting(false)
            }
            .accessibilityHidden(true)
    }
}
