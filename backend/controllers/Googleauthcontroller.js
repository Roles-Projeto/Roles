"use strict";

/**
 * Login / cadastro com Google
 *
 * Rota: POST /usuarios/google
 * Body: { credential: "<ID token do Google>" }
 *
 * Resposta (mesmo formato do login normal depois do 2FA):
 *   { id, token, nome_completo, email, telefone, foto_perfil, role }
 *
 * Dependência: google-auth-library
 * Variáveis de ambiente: GOOGLE_CLIENT_ID, JWT_SECRET
 */

const { OAuth2Client } = require("google-auth-library");
const jwt = require("jsonwebtoken");
const db = require("../db/db_config");

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);


/* ════════════════════════════════════════
   HELPERS
════════════════════════════════════════ */

/*
 * db.query pode devolver { rows } (pg) ou o array direto,
 * dependendo de como o db_config foi escrito.
 */
function linhas(resultado) {
    return Array.isArray(resultado)
        ? resultado
        : (resultado && resultado.rows) || [];
}

async function buscarPorGoogleId(googleId) {
    const r = await db.query(
        "SELECT * FROM usuarios WHERE google_id = ? LIMIT 1",
        [googleId]
    );
    return linhas(r)[0];
}

async function buscarPorEmail(email) {
    const r = await db.query(
        "SELECT * FROM usuarios WHERE email = ? LIMIT 1",
        [email]
    );
    return linhas(r)[0];
}

async function buscarPorId(id) {
    const r = await db.query(
        "SELECT * FROM usuarios WHERE id = ? LIMIT 1",
        [id]
    );
    return linhas(r)[0];
}

function detectarNavegador(ua) {
    if (!ua) return "Desconhecido";
    if (ua.includes("Firefox")) return "Firefox";
    if (ua.includes("Edg")) return "Edge";
    if (ua.includes("Chrome")) return "Chrome";
    if (ua.includes("Safari")) return "Safari";
    return "Navegador";
}

function detectarDispositivo(ua) {
    if (!ua) return "Desktop";
    return /Mobi|Android/i.test(ua) ? "Mobile" : "Desktop";
}


/* ════════════════════════════════════════
   LOGIN / CADASTRO COM GOOGLE
════════════════════════════════════════ */

exports.loginGoogle = async (req, res) => {

    try {

        if (!process.env.GOOGLE_CLIENT_ID) {
            console.error("❌ GOOGLE_CLIENT_ID não configurado no .env");
            return res.status(500).json({
                erro: "Login com Google não está configurado no servidor."
            });
        }

        const { credential } = req.body || {};

        if (!credential) {
            return res.status(400).json({ erro: "Token do Google ausente." });
        }


        /* Valida assinatura, expiração e audience do token */
        const ticket = await client.verifyIdToken({
            idToken: credential,
            audience: process.env.GOOGLE_CLIENT_ID
        });

        const payload = ticket.getPayload();

        const googleId = payload.sub;
        const email = payload.email;
        const nome = payload.name || email;
        const foto = payload.picture || null;


        if (!email || !payload.email_verified) {
            return res.status(401).json({
                erro: "O e-mail da conta Google não está verificado."
            });
        }


        /* 1) Procura primeiro pelo google_id; depois pelo e-mail */
        let usuario = await buscarPorGoogleId(googleId);

        if (!usuario) {
            usuario = await buscarPorEmail(email);
        }


        if (!usuario) {

            /* ── Cadastro automático ── */
            try {

                await db.query(
                    `INSERT INTO usuarios
                        (nome_completo, email, google_id, foto_perfil, verificado)
                     VALUES (?, ?, ?, ?, ?)`,
                    [nome, email, googleId, foto, 1]
                );

            } catch (errInsert) {

                /*
                 * 23505 = violação de UNIQUE (duas requisições ao
                 * mesmo tempo criando o mesmo usuário). Não é erro:
                 * é só buscar de novo logo abaixo.
                 */
                if (errInsert.code !== "23505") {
                    throw errInsert;
                }
            }

            usuario = await buscarPorGoogleId(googleId)
                   || await buscarPorEmail(email);

        } else if (!usuario.google_id) {

            /*
             * Conta já existia por e-mail/senha: vincula o Google a ela.
             * O Google já confirmou o e-mail, então marca como verificada
             * e aproveita a foto se a conta ainda não tinha uma.
             */
            await db.query(
                `UPDATE usuarios
                    SET google_id = ?,
                        foto_perfil = COALESCE(foto_perfil, ?),
                        verificado = 1
                  WHERE id = ?`,
                [googleId, foto, usuario.id]
            );

            usuario = await buscarPorId(usuario.id);
        }


        if (!usuario) {
            return res.status(500).json({ erro: "Não foi possível criar a conta." });
        }


        /* ── Respeita o bloqueio temporário de conta ── */
        if (usuario.bloqueado_ate) {

            const bloqueadoAte = new Date(usuario.bloqueado_ate);

            if (bloqueadoAte > new Date()) {

                const minutosRestantes = Math.max(
                    1,
                    Math.ceil((bloqueadoAte - new Date()) / 60000)
                );

                return res.status(429).json({
                    erro: "Conta bloqueada temporariamente.",
                    bloqueado: true,
                    minutosRestantes,
                    mensagem:
                        `Conta bloqueada temporariamente. Tente novamente em ${minutosRestantes} minuto(s) ou entre em contato com o suporte.`,
                    suporte: true
                });
            }
        }


        /* ── Login concluído: zera tentativas de senha ── */
        await db.query(
            `UPDATE usuarios
                SET tentativas_login = 0,
                    bloqueado_ate = NULL,
                    ultima_tentativa = NULL
              WHERE id = ?`,
            [usuario.id]
        ).catch(() => { });


        /*
         * Token no MESMO formato do authController.finalizarLogin
         * (id, email, role, 2h), senão rotas de admin e outros
         * middlewares rejeitam o token do Google.
         */
        const token = jwt.sign(
            {
                id: usuario.id,
                email: usuario.email,
                role: usuario.role
            },
            process.env.JWT_SECRET,
            { expiresIn: "2h" }
        );


        /* ── Registra o acesso no histórico ── */
        const ua = req.headers["user-agent"] || "";

        const ip = String(
            req.headers["x-forwarded-for"] ||
            req.socket?.remoteAddress ||
            "—"
        ).slice(0, 64);

        const navegador = detectarNavegador(ua);
        const dispositivo = `${navegador} — ${detectarDispositivo(ua)}`;

        await db.query(
            `INSERT INTO login_historico
                (usuario_id, ip, dispositivo, navegador)
             VALUES (?, ?, ?, ?)`,
            [usuario.id, ip, dispositivo, navegador]
        ).catch(() => { });


        return res.json({
            id: usuario.id,
            token,
            nome_completo: usuario.nome_completo || nome,
            email: usuario.email,
            telefone: usuario.telefone || "",
            foto_perfil: usuario.foto_perfil || foto || "",
            role: usuario.role
        });


    } catch (err) {

        console.error("❌ Erro no login com Google:", err.message);

        const erroDeToken =
            /token|audience|recipient|signature|expired|jwt|Wrong/i.test(err.message || "");

        return res.status(erroDeToken ? 401 : 500).json({
            erro: erroDeToken
                ? "Token do Google inválido ou expirado."
                : "Erro interno ao entrar com o Google. Tente novamente."
        });
    }
};