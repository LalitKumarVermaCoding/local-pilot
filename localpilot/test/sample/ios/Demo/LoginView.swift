import SwiftUI

struct LoginView: View {
    @State private var email = ""
    @State private var password = ""
    var onLogin: (String, String) -> Void

    var body: some View {
        VStack(spacing: 12) {
            Text("Welcome back").font(.largeTitle)
            TextField("Email", text: $email)
            SecureField("Password", text: $password)
            Button("Log in") { onLogin(email, password) }
                .padding()
                .background(Color(white: 0.2))
                .foregroundColor(.white)
                .cornerRadius(8)
        }
        .padding(24)
    }
}
