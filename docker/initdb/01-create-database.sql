\getenv owner_password SYNO_OWNER_PASSWORD
\getenv app_password SYNO_APP_PASSWORD

\if :{?app_password}
  \set owner_createdb nocreatedb
\else
  \set owner_createdb createdb
\endif

select format('create role syno_owner login nosuperuser %s nocreaterole nobypassrls password %L',
              :'owner_createdb', :'owner_password')
 where not exists (select 1 from pg_roles where rolname = 'syno_owner') \gexec
select 'create database syno_core owner syno_owner'
 where not exists (select 1 from pg_database where datname = 'syno_core') \gexec

\if :{?app_password}
  select format('create role syno_app login nosuperuser nocreatedb nocreaterole noinherit nobypassrls password %L',
                :'app_password')
   where not exists (select 1 from pg_roles where rolname = 'syno_app') \gexec
  grant connect on database syno_core to syno_app;
\endif
