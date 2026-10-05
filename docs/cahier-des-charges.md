# Atlas

## 1. Contexte

**Atlas** est une console personnelle « chat-first » : on discute avec un assistant, qui propose des actions à approuver. L'agent ne fait rien sans validation.

## 2. Objectifs

1. **Construire une application** - un prototype fonctionnel de l'agent Atlas (phase P0 du projet complet).
2. **Apprendre et documenter l'usage des agents IA** - comment on les architecture, comment on limite la consommation de tokens, à quoi servent les skills.

## 3. Fonctionnalités

- Chat avec réponse streamée et appel d'outils.
- File d'approbation : l'agent propose, l'utilisateur approuve / édite / rejette.
- Journal d'audit de chaque action de l'agent.
- Abstraction de fournisseur IA (opencode-go en principal, un adaptateur secondaire).

### 3.1 Ce que l'agent sait faire

L'agent ne se contente pas de répondre : il **agit** sur les données de l'utilisateur. Chaque action passe par un outil, et chaque outil produit une proposition en attente d'approbation.

| Domaine | Actions |
|---|---|
| E-mail | Lire la boîte, chercher dans l'historique, résumer un fil, rédiger une réponse, envoyer |
| Calendrier | Lister les événements, trouver un créneau, créer un événement, détecter un conflit |
| Tâches | Créer, prioriser, échéancer, compléter |
| Notes | Prendre une note, la relier à un e-mail ou un événement, la retrouver |

Règle transverse : **aucune action sortante sans approbation explicite**. L'agent prépare, l'utilisateur décide.

## 4. Besoins fonctionnels

| # | Besoin | Critère |
|---|---|---|
| B1 | Conversation | Une question reçoit une réponse streamée ; l'historique est conservé |
| B2 | Outils | Le modèle peut appeler des outils (recherche, création de proposition) |
| B3 | Approbation | Une proposition apparaît en file, trois actions possibles, chaque transition est journalisée |
| B4 | Temps réel | La file se met à jour sans rechargement de page |
| B5 | Sécurité | Toute route API exige une session authentifiée, sauf la sonde de santé |
| B6 | Fournisseurs | Le fournisseur IA est configurable par variable d'environnement |
| B7 | Actions réelles | Une action approuvée est exécutée par l'outil concerné et son résultat est journalisé (voir §6) |
| B8 | Outils extensibles | Une nouvelle capacité s'ajoute sans modifier le cœur du chat |

## 5. Contraintes

- Pile imposée : SvelteKit, Hono, oRPC, Drizzle/PostgreSQL, Better-Auth, Bun.
- Pas de secret dans le dépôt.
- Tests d'abord : chaque fonctionnalité est couverte par un test.

## 6. Périmètre de P0

P0 livre les fondations : conversation streamée, outils, file d'approbation et journal
d'audit. Les actions de B7 qui sortent de l'application (envoi d'e-mail, écriture d'un
événement) arrivent en P1 avec le connecteur IMAP/SMTP, puis en P2 avec CalDAV.

En P0, une proposition approuvée passe donc de `pending` à `approved` : la transition est
écrite et journalisée, mais aucun outil n'envoie encore de courrier ni n'écrit dans un
calendrier. B7 est satisfait à partir de P1.

Répartition :

| Besoin | P0 | Plus tard |
|---|---|---|
| B1 Conversation, B2 Outils, B3 Approbation, B4 Temps réel, B5 Sécurité, B6 Fournisseurs, B8 Outils extensibles | oui | |
| B7 Actions réelles | transition + journal | exécution réelle, P1 et P2 |

## 7. Volet de recherche

| Question | Expérience |
|---|---|
| Comment limiter les tokens ? | Lecture large vs. recherche ciblée + lecture de plages |
| Quand un skill vaut-il le coup ? | Consigne directe vs. skill chargée à la demande |
| Quand déléguer à un sous-agent ? | Traitement direct vs. sous-agent sur une tranche indépendante |
| À quoi servent MCP et plugins ? | Outils codés en dur vs. outils exposés en MCP / chargés en plugin |
| Quelle quantité de contexte l'agent doit-il charger ? | Tout l'historique vs. sélection des seuls messages pertinents |

Mesures retenues : tokens consommés, nombre d'itérations, temps, taux de réussite, qualité de l'action produite. Les données sont conservées dans le dépôt.
