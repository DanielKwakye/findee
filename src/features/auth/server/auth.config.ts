import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { encode } from 'next-auth/jwt';
import { authenticateCredentials } from '@/features/auth/server/auth.service';
import { authenticateCustomerOtp } from '@/features/auth/server/auth.customer';
import { db } from '@/lib/db';

const customerSessionMaxAge = 30 * 24 * 60 * 60;
const adminSessionMaxAge = 8 * 60 * 60;

export const { handlers, auth, signIn, signOut } = NextAuth({
    pages: { signIn: '/login' },
    session: { strategy: 'jwt', maxAge: customerSessionMaxAge },
    jwt: {
        /** Encodes the session token with the lifetime for the authenticated role. */
        encode(params) {
            return encode({
                ...params,
                maxAge:
                    params.token?.role === 'CUSTOMER' ? customerSessionMaxAge : adminSessionMaxAge,
            });
        },
    },
    providers: [
        Credentials({
            credentials: { email: { type: 'email' }, password: { type: 'password' } },
            authorize: authenticateCredentials,
        }),
        Credentials({
            id: 'customer-otp',
            credentials: { email: { type: 'email' }, code: { type: 'text' } },
            authorize: authenticateCustomerOtp,
        }),
    ],
    callbacks: {
        /** Carries the authenticated account identity into the encrypted session token. */
        async jwt({ token, user }) {
            if (user) {
                token.sub = user.id;
                token.role = user.role;
                token.passwordResetVersion = user.passwordResetVersion;
            }
            // Reject previously issued sessions as soon as the account is closed.
            if (token.sub) {
                const account = await db.user.findUnique({
                    where: { id: token.sub },
                    select: { closedAt: true, deactivatedAt: true, passwordResetVersion: true },
                });
                if (!account || account.closedAt || account.deactivatedAt) return null;
                if (
                    token.role === 'ADMIN' &&
                    token.passwordResetVersion !== (account.passwordResetVersion ?? undefined)
                ) {
                    return null;
                }
            }
            return token;
        },
        /** Exposes only safe account details to session consumers. */
        session({ session, token }) {
            if (token.sub) session.user.id = token.sub;
            session.user.role = token.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER';
            if (session.user.role === 'ADMIN')
                return {
                    ...session,
                    expires: new Date(Date.now() + adminSessionMaxAge * 1_000).toISOString(),
                };
            return session;
        },
    },
});
