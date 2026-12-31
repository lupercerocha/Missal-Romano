-- Libera a CONSULTA da escala no app Acólitos, sem login.
-- Mostra só: o mês, quem foi escalado em cada serviço e os serviços cancelados.
-- Não libera restrições, observações, disponibilidades nem alteração de nada.
-- Rode uma vez no Supabase: SQL Editor > New query > cole > Run.

create or replace view public.escala_publica as
  select chave, atribuicoes from public.escalas_salvas;

create or replace view public.excecoes_publicas as
  select evento_id, data from public.excecoes where acao = 'cancelar';

revoke all on public.escala_publica, public.excecoes_publicas from anon, authenticated;
grant select on public.escala_publica, public.excecoes_publicas to anon, authenticated;

-- Para desfazer:
-- drop view public.escala_publica; drop view public.excecoes_publicas;
